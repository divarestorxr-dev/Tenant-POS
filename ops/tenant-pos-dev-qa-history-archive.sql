-- One-time, local Tenant POS DEV archival classification. No startup migration.
-- Approved scope: exact historical QA snapshot, not real transactions.
-- Execute only on tenant-pos-dev-postgres / tenant_dev after exact reviewed
-- report/event guards are deployed, with an approved maintenance window,
-- verified snapshot and distinct Owner review + explicit application approval.
-- Caller must use BEGIN; SET LOCAL cst.tenant_pos_dev='on'; ... COMMIT.
-- Original status values are retained in the separately verified local snapshot.
-- No DELETE, new journal, accounting posting, tax-rate change, sequence reset,
-- receipt/line modification or remote/PROD operation.

DO $archive$
DECLARE
  n integer;
  d text;
  item record;
BEGIN
  IF current_database() <> 'tenant_dev' OR
      current_setting('cst.tenant_pos_dev',true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'Explicit local Tenant POS DEV required';
  END IF;
  PERFORM set_config('lock_timeout','5s',true);
  PERFORM pg_advisory_xact_lock(740,3892);
  LOCK TABLE public.accounting_entries, public.tax_transactions,
    public.finance_payment_events IN SHARE ROW EXCLUSIVE MODE;
  LOCK TABLE public.accounting_entry_lines, public.accounting_payments,
    public.tenant_payments, public.tenant_receipts, public.tenants,
    public.tenant_invoices, public.audit_logs, public.bank_mutations,
    public.bank_recon_audit_logs, public.bank_reconciliation_matches IN SHARE MODE;

  CREATE TEMP TABLE qa_archive_e ON COMMIT DROP AS
  SELECT e.* FROM public.accounting_entries e
  WHERE e.id BETWEEN 1 AND 135 AND e.company_id=5
    AND e.source='tenant_rent_payment' AND e.source_module='pos_payment'
    AND e.source_table='tenant_payments' AND e.status='posted'
    AND e.description LIKE 'POS Payment — [TEST:%'
    AND NOT EXISTS(SELECT 1 FROM public.tenant_payments p WHERE p.id=e.source_id)
    AND EXISTS(SELECT 1 FROM public.audit_logs a
      WHERE a.entity_type='payment' AND a.entity_id::text=e.source_id::text
        AND a.action='create_payment'
        AND (coalesce(a.user_email,'') LIKE '%@test.local'
          OR coalesce(a.user_name,'') ~* '^Test |^Dev '));

  CREATE TEMP TABLE qa_archive_l ON COMMIT DROP AS
    SELECT l.* FROM public.accounting_entry_lines l JOIN pg_temp.qa_archive_e e ON e.id=l.entry_id;
  CREATE TEMP TABLE qa_archive_t ON COMMIT DROP AS
    SELECT t.* FROM public.tax_transactions t JOIN pg_temp.qa_archive_e e ON t.correlation_id='ppn-'||e.correlation_id;
  CREATE TEMP TABLE qa_archive_f ON COMMIT DROP AS
    SELECT f.* FROM public.finance_payment_events f JOIN pg_temp.qa_archive_e e
      ON f.source_table='tenant_payments' AND f.source_id=e.source_id;
  CREATE TEMP TABLE qa_archive_r ON COMMIT DROP AS
    SELECT r.* FROM public.tenant_receipts r JOIN pg_temp.qa_archive_e e
      ON r.payment_id=e.source_id AND r.journal_id=e.correlation_id;

  -- Exact row-set hashes from the verified read-only 585-row DEV snapshot.
  -- Any data drift or partial execution refuses, rather than broadening scope.
  FOR item IN SELECT * FROM (VALUES
    ('qa_archive_e',135,'e4d7e8906f472a73cfaef72bdc7c3c436641c127a16e241717e448af6891d96b'),
    ('qa_archive_l',135,'879a4d3653cd67e41588ca3b937fcab1ff8c4cc4b8f939ee80791fb8e199037f'),
    ('qa_archive_t',135,'d6a8a17e228f2bab8e8c0a7b4a8abe3fa8cbc3bce3065d5a52af6da1e7630b2f'),
    ('qa_archive_f',120,'7233ba69ac211cad381f3d82f755d395b681bd345a1eefaf30cd360f5cdba273'),
    ('qa_archive_r',60,'b17aaf2f6b98279f665ad48e5841a240797901bbbdb8c0361beb57f69e49b6d0')
  ) AS v(tab, expected_n, expected_digest)
  LOOP
    EXECUTE format('SELECT count(*),encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(x) ORDER BY id)::text,''[]''),''UTF8'')),''hex'') FROM pg_temp.%I x',item.tab)
      INTO n,d;
    IF n<>item.expected_n OR d IS DISTINCT FROM item.expected_digest THEN
      RAISE EXCEPTION 'Reviewed QA snapshot differs: %',item.tab;
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM public.accounting_payments p JOIN pg_temp.qa_archive_e e
      ON p.entry_id=e.id OR (p.source_table='tenant_payments' AND p.source_id=e.source_id))
    OR EXISTS (SELECT 1 FROM public.bank_mutations b JOIN pg_temp.qa_archive_e e
      ON b.journal_id=e.correlation_id OR b.journal_id=e.entry_number
         OR b.matched_payment_id=e.source_id OR (b.source_table='tenant_payments' AND b.source_id=e.source_id))
    OR EXISTS (SELECT 1 FROM public.bank_mutations b JOIN pg_temp.qa_archive_f f
      ON b.matched_order_id=f.id)
    OR EXISTS (SELECT 1 FROM public.bank_recon_audit_logs a JOIN pg_temp.qa_archive_e e
      ON a.journal_id=e.correlation_id OR a.journal_id=e.entry_number)
    OR EXISTS (SELECT 1 FROM public.bank_recon_audit_logs a JOIN pg_temp.qa_archive_f f
      ON a.finance_payment_event_id=f.id)
    OR EXISTS (SELECT 1 FROM public.bank_reconciliation_matches m JOIN pg_temp.qa_archive_f f
      ON m.candidate_type='payment_event' AND m.candidate_id=f.id)
    OR EXISTS (SELECT 1 FROM public.bank_reconciliation_matches m JOIN pg_temp.qa_archive_e e
      ON m.candidate_type='payment' AND m.candidate_id=e.source_id) THEN
    RAISE EXCEPTION 'Unexpected active accounting/bank reference';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_temp.qa_archive_t t JOIN pg_temp.qa_archive_e e
      ON t.correlation_id='ppn-'||e.correlation_id
      WHERE t.status IS DISTINCT FROM 'posted' OR t.company_id IS DISTINCT FROM e.company_id
        OR t.source_id IS DISTINCT FROM e.source_id)
    OR EXISTS (SELECT 1 FROM pg_temp.qa_archive_f f JOIN pg_temp.qa_archive_e e ON f.source_id=e.source_id
      LEFT JOIN public.tenants t ON t.id=f.tenant_id
      WHERE f.source_app IS DISTINCT FROM 'tenant_pos' OR f.source_module IS DISTINCT FROM 'pos_sale'
        OR f.direction IS DISTINCT FROM 'IN' OR f.bank_mutation_id IS NOT NULL
        OR f.is_reconciled IS DISTINCT FROM false OR f.amount<>e.total_debit
        OR f.payment_status NOT IN ('confirmed','waiting_confirmation')
        OR t.business_name IS NULL OR t.business_name NOT LIKE '[TEST:%'
        OR position(t.business_name in e.description)=0
        OR EXISTS(SELECT 1 FROM public.tenant_invoices i WHERE i.id=f.invoice_id))
    OR EXISTS (SELECT 1 FROM pg_temp.qa_archive_r r JOIN pg_temp.qa_archive_e e ON r.payment_id=e.source_id
      LEFT JOIN public.tenants t ON t.id=r.tenant_id
      WHERE r.journal_id IS DISTINCT FROM e.correlation_id OR r.wa_status IS DISTINCT FROM 'skipped'
        OR r.business_name IS NULL OR r.business_name NOT LIKE '[TEST:%'
        OR t.business_name IS DISTINCT FROM r.business_name OR r.amount_paid::numeric<>e.total_debit
        OR EXISTS(SELECT 1 FROM public.tenant_invoices i WHERE i.id=r.invoice_id)) THEN
    RAISE EXCEPTION 'QA provenance/link postcondition no longer valid';
  END IF;

  -- Retain every original identifier and all other values, including timestamps.
  UPDATE public.accounting_entries e SET status='archived_test'
    FROM pg_temp.qa_archive_e q WHERE e.id=q.id AND e.status='posted';
  GET DIAGNOSTICS n=ROW_COUNT;
  IF n<>135 THEN RAISE EXCEPTION 'Journal count changed'; END IF;
  UPDATE public.tax_transactions t SET status='archived_test'
    FROM pg_temp.qa_archive_t q WHERE t.id=q.id AND t.status='posted';
  GET DIAGNOSTICS n=ROW_COUNT;
  IF n<>135 THEN RAISE EXCEPTION 'Tax count changed'; END IF;
  UPDATE public.finance_payment_events f SET payment_status='archived_test'
    FROM pg_temp.qa_archive_f q WHERE f.id=q.id AND f.payment_status=q.payment_status;
  GET DIAGNOSTICS n=ROW_COUNT;
  IF n<>120 THEN RAISE EXCEPTION 'Event count changed'; END IF;

  IF EXISTS(SELECT 1 FROM pg_temp.qa_archive_e q LEFT JOIN public.accounting_entries e USING(id)
      WHERE e.status IS DISTINCT FROM 'archived_test' OR (to_jsonb(e)-'status') IS DISTINCT FROM (to_jsonb(q)-'status'))
    OR EXISTS(SELECT 1 FROM pg_temp.qa_archive_t q LEFT JOIN public.tax_transactions t USING(id)
      WHERE t.status IS DISTINCT FROM 'archived_test' OR (to_jsonb(t)-'status') IS DISTINCT FROM (to_jsonb(q)-'status'))
    OR EXISTS(SELECT 1 FROM pg_temp.qa_archive_f q LEFT JOIN public.finance_payment_events f USING(id)
      WHERE f.payment_status IS DISTINCT FROM 'archived_test' OR (to_jsonb(f)-'payment_status') IS DISTINCT FROM (to_jsonb(q)-'payment_status'))
    OR EXISTS(SELECT 1 FROM pg_temp.qa_archive_l q LEFT JOIN public.accounting_entry_lines l USING(id) WHERE to_jsonb(l) IS DISTINCT FROM to_jsonb(q))
    OR EXISTS(SELECT 1 FROM pg_temp.qa_archive_r q LEFT JOIN public.tenant_receipts r USING(id) WHERE to_jsonb(r) IS DISTINCT FROM to_jsonb(q)) THEN
    RAISE EXCEPTION 'Unexpected historical record change';
  END IF;
  RAISE NOTICE 'QA_ARCHIVE_PRECOMMIT=135_JOURNALS_135_TAX_120_EVENTS; 135_LINES_60_RECEIPTS_UNCHANGED';
END $archive$;
