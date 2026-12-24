-- CANDIDATE ONLY — Tenant POS local DEV; never a startup migration.
-- Reviewed, separately Owner-approved application required. Run only in a
-- controlled transaction on the verified dedicated local runtime database.
-- Fixed approved scope from the 2026-12-15 read-only audit; fail on any drift.
-- No COMMIT here. No financial, invoice, booth, contract, or status correction.
DO $alignment$
DECLARE
  protected_tables constant text[] := ARRAY[
    'companies','mall_sites','mall_units','tenant_invoices','tenant_payments',
    'tenant_receipts','accounting_entries','accounting_entry_lines',
    'accounting_journals','accounting_payments','finance_payment_events',
    'bank_mutations','consolidated_invoices','consolidated_invoice_items',
    'audit_logs','wa_send_logs','draft_agreements_wa_log','registration_link_wa_log','tax_settings','tax_transactions'
  ];
  protected_relation text;
  old_digest text;
  new_digest text;
  tenant_count int;
  booking_count int;
  tenant_fields_before text;
  booking_fields_before text;
  other_tenants_before text;
  other_bookings_before text;
BEGIN
  IF current_database() <> 'tenant_dev'
     OR current_setting('cst.tenant_pos_dev', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'Explicit dedicated local Tenant POS DEV session required';
  END IF;
  PERFORM set_config('lock_timeout','5s',true);
  PERFORM pg_advisory_xact_lock(740, 8716);
  FOREACH protected_relation IN ARRAY protected_tables LOOP
    EXECUTE format('LOCK TABLE public.%I IN SHARE MODE', protected_relation);
  END LOOP;
  LOCK TABLE public.tenants, public.tenant_bookings IN SHARE ROW EXCLUSIVE MODE;

  -- Derive numeric company IDs from master site/company codes rather than
  -- copying IDs between environments or inferring ownership from booth labels.
  CREATE TEMP TABLE company_alignment_tenant_plan ON COMMIT DROP AS
    SELECT t.id, s.id AS site_id, c.id AS company_id
    FROM (VALUES (1),(2),(3),(4)) AS e(id)
    JOIN public.tenants t ON t.id=e.id
    JOIN public.mall_sites s ON s.id=t.site_id AND s.code='TOD_M1_BANDARA'
    JOIN public.companies c ON c.id=s.company_id AND c.code='ERA'
    WHERE t.company_id IS NULL;

  CREATE TEMP TABLE company_alignment_booking_plan ON COMMIT DROP AS
    SELECT b.id, s.id AS site_id, c.id AS company_id, b.tenant_id
    FROM (VALUES
      (1,1,'TOD_M1_BANDARA','ERA'),(2,2,'TOD_M1_BANDARA','ERA'),
      (3,3,'TOD_M1_BANDARA','ERA'),(342,560,'TOD_M1_BANDARA','ERA'),
      (4,5,'SPORT_CENTER_BANDARA','CST'),(5,6,'SPORT_CENTER_BANDARA','CST'),
      (6,7,'SPORT_CENTER_BANDARA','CST'),(7,8,'SPORT_CENTER_BANDARA','CST'),
      (8,9,'SPORT_CENTER_BANDARA','CST'),(9,10,'SPORT_CENTER_BANDARA','CST'),
      (10,11,'SPORT_CENTER_BANDARA','CST'),(11,12,'SPORT_CENTER_BANDARA','CST')
    ) AS e(id,tenant_id,site_code,company_code)
    JOIN public.tenant_bookings b ON b.id=e.id AND b.tenant_id=e.tenant_id
    JOIN public.tenants t ON t.id=b.tenant_id AND t.site_id=b.site_id
    JOIN public.mall_sites s ON s.id=b.site_id AND s.code=e.site_code
    JOIN public.companies c ON c.id=s.company_id AND c.code=e.company_code
    WHERE b.company_id IS NULL
      AND (t.company_id=c.id OR t.id IN (SELECT id FROM company_alignment_tenant_plan));

  IF (SELECT count(*) FROM company_alignment_tenant_plan) <> 4
     OR (SELECT count(*) FROM company_alignment_booking_plan) <> 12
     OR (SELECT count(*) FROM public.tenants WHERE company_id IS NULL) <> 4
     OR (SELECT count(*) FROM public.tenant_bookings WHERE company_id IS NULL) <> 12
     OR EXISTS (
       SELECT 1 FROM public.tenant_invoices i
       JOIN company_alignment_booking_plan p ON p.id=i.booking_id
       WHERE i.site_id IS DISTINCT FROM p.site_id OR (i.company_id IS NOT NULL AND i.company_id<>p.company_id)
     ) THEN
    RAISE EXCEPTION 'Reviewed company alignment scope or related invoice mapping changed';
  END IF;

  CREATE TEMP TABLE company_alignment_protected (relation_name text PRIMARY KEY, digest text NOT NULL) ON COMMIT DROP;
  FOREACH protected_relation IN ARRAY protected_tables LOOP
    EXECUTE format('SELECT md5(coalesce(string_agg(to_jsonb(t)::text, ''|'' ORDER BY to_jsonb(t)::text), '''')) FROM public.%I t',protected_relation) INTO old_digest;
    INSERT INTO company_alignment_protected VALUES (protected_relation,old_digest);
  END LOOP;
  SELECT md5(coalesce(string_agg((to_jsonb(t)-'company_id')::text,'|' ORDER BY id),'')) INTO tenant_fields_before FROM public.tenants t;
  SELECT md5(coalesce(string_agg((to_jsonb(b)-'company_id')::text,'|' ORDER BY id),'')) INTO booking_fields_before FROM public.tenant_bookings b;
  SELECT md5(coalesce(string_agg(to_jsonb(t)::text,'|' ORDER BY id),'')) INTO other_tenants_before FROM public.tenants t WHERE id NOT IN (SELECT id FROM company_alignment_tenant_plan);
  SELECT md5(coalesce(string_agg(to_jsonb(b)::text,'|' ORDER BY id),'')) INTO other_bookings_before FROM public.tenant_bookings b WHERE id NOT IN (SELECT id FROM company_alignment_booking_plan);

  UPDATE public.tenants t SET company_id=p.company_id
    FROM company_alignment_tenant_plan p WHERE t.id=p.id AND t.company_id IS NULL;
  GET DIAGNOSTICS tenant_count=ROW_COUNT;
  UPDATE public.tenant_bookings b SET company_id=p.company_id
    FROM company_alignment_booking_plan p WHERE b.id=p.id AND b.company_id IS NULL;
  GET DIAGNOSTICS booking_count=ROW_COUNT;

  IF tenant_count<>4 OR booking_count<>12
     OR EXISTS (SELECT 1 FROM company_alignment_tenant_plan p JOIN public.tenants t ON t.id=p.id WHERE t.company_id IS DISTINCT FROM p.company_id)
     OR EXISTS (SELECT 1 FROM company_alignment_booking_plan p JOIN public.tenant_bookings b ON b.id=p.id WHERE b.company_id IS DISTINCT FROM p.company_id)
     OR tenant_fields_before IS DISTINCT FROM (SELECT md5(coalesce(string_agg((to_jsonb(t)-'company_id')::text,'|' ORDER BY id),'')) FROM public.tenants t)
     OR booking_fields_before IS DISTINCT FROM (SELECT md5(coalesce(string_agg((to_jsonb(b)-'company_id')::text,'|' ORDER BY id),'')) FROM public.tenant_bookings b)
     OR other_tenants_before IS DISTINCT FROM (SELECT md5(coalesce(string_agg(to_jsonb(t)::text,'|' ORDER BY id),'')) FROM public.tenants t WHERE id NOT IN (SELECT id FROM company_alignment_tenant_plan))
     OR other_bookings_before IS DISTINCT FROM (SELECT md5(coalesce(string_agg(to_jsonb(b)::text,'|' ORDER BY id),'')) FROM public.tenant_bookings b WHERE id NOT IN (SELECT id FROM company_alignment_booking_plan)) THEN
    RAISE EXCEPTION 'Company alignment postcondition or field preservation failed';
  END IF;
  FOREACH protected_relation IN ARRAY protected_tables LOOP
    SELECT p.digest INTO STRICT old_digest FROM company_alignment_protected p WHERE p.relation_name=protected_relation;
    EXECUTE format('SELECT md5(coalesce(string_agg(to_jsonb(t)::text, ''|'' ORDER BY to_jsonb(t)::text), '''')) FROM public.%I t',protected_relation) INTO new_digest;
    IF new_digest IS DISTINCT FROM old_digest THEN
      RAISE EXCEPTION 'Protected table changed: %', protected_relation;
    END IF;
  END LOOP;
  RAISE NOTICE 'COMPANY_ALIGNMENT_DEV: tenants=%, bookings=%, protected_tables=%',tenant_count,booking_count,cardinality(protected_tables);
END
$alignment$;
