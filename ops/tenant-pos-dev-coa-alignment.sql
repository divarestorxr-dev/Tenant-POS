-- Tenant POS local DEV only; not a startup migration.
-- Run only on the verified tenant-pos-dev-postgres / tenant_dev database,
-- after distinct authorized review and Owner approval, inside one transaction
-- with SET LOCAL cst.tenant_pos_dev = 'on'. Never execute on Supabase or PROD.
-- Mapping verified against the CST-DEV company codes, not numeric IDs across DBs.
-- No replay, financial posting, historical journal changes, or tax rate changes.
DO $$
DECLARE
  legacy_id integer;
  new_count integer;
  retired_count integer;
  item record;
BEGIN
  IF current_database() <> 'tenant_dev'
     OR current_setting('cst.tenant_pos_dev', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'Explicit local Tenant POS DEV session required';
  END IF;

  PERFORM set_config('lock_timeout', '5s', true);
  PERFORM pg_advisory_xact_lock(740, 3891);

  -- Stabilize company/site mapping and all observed legacy-account references.
  LOCK TABLE public.companies, public.mall_sites,
    public.accounting_journals, public.accounting_entry_lines,
    public.bank_coa_rules, public.operational_expenses, public.other_income
    IN SHARE MODE;
  LOCK TABLE public.chart_of_accounts IN SHARE ROW EXCLUSIVE MODE;

  IF NOT EXISTS (
    SELECT 1 FROM public.companies c JOIN public.mall_sites s ON s.company_id=c.id
    WHERE c.id=1 AND c.code='CST' AND s.code='SPORT_CENTER_BANDARA'
  ) OR NOT EXISTS (
    SELECT 1 FROM public.companies c JOIN public.mall_sites s ON s.company_id=c.id
    WHERE c.id=5 AND c.code='ERA' AND s.code='TOD_M1_BANDARA'
  ) THEN
    RAISE EXCEPTION 'Local DEV company/site mapping changed';
  END IF;

  SELECT id INTO STRICT legacy_id FROM public.chart_of_accounts
   WHERE company_id=5 AND id=19 AND code='4-1010-ERA'
     AND name='Pendapatan Sewa Tenant' AND account_type='pendapatan';

  IF EXISTS (SELECT 1 FROM public.accounting_entry_lines WHERE account_id=legacy_id)
     OR EXISTS (SELECT 1 FROM public.accounting_journals WHERE default_debit_account_id=legacy_id)
     OR EXISTS (SELECT 1 FROM public.bank_coa_rules WHERE coa_code='4-1010-ERA')
     OR EXISTS (SELECT 1 FROM public.operational_expenses WHERE coa_code='4-1010-ERA')
     OR EXISTS (SELECT 1 FROM public.other_income WHERE coa_code='4-1010-ERA') THEN
    RAISE EXCEPTION 'Legacy ERA account has references; separate reconciliation required';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.chart_of_accounts
    WHERE company_id=1 AND code='4-1021-CST' AND is_active IS TRUE
  ) THEN
    RAISE EXCEPTION 'Existing CST rent account missing';
  END IF;

  -- Refuse new ambiguity instead of overwriting, merging, or renaming other accounts.
  IF EXISTS (
    SELECT 1 FROM public.chart_of_accounts
    WHERE company_id=5 AND is_active IS TRUE
      AND (code LIKE '4-1021-%' OR code LIKE '4-1025-%')
      AND code <> '4-1021-ER'
  ) OR EXISTS (
    SELECT 1 FROM public.chart_of_accounts
    WHERE company_id IN (1,5) AND is_active IS TRUE
      AND (code LIKE '2-1020-%' OR name ILIKE '%PPN%keluaran%')
      AND NOT ((company_id=1 AND code='2-1020-CST') OR
               (company_id=5 AND code='2-1020-ER'))
  ) THEN
    RAISE EXCEPTION 'Alternative active rent/PPN account; review required';
  END IF;

  FOR item IN
    SELECT * FROM (VALUES
      (5, '4-1021-ER', 'Pendapatan Sewa Tenant ER', 'pendapatan'),
      (5, '2-1020-ER', 'PPN Keluaran ER', 'liability'),
      (1, '2-1020-CST', 'PPN Keluaran CST', 'liability')
    ) AS v(company_id, code, name, account_type)
  LOOP
    IF EXISTS (
      SELECT 1 FROM public.chart_of_accounts a
      WHERE a.company_id=item.company_id AND a.code=item.code
        AND (a.name IS DISTINCT FROM item.name
          OR a.account_type IS DISTINCT FROM item.account_type
          OR a.is_active IS DISTINCT FROM true)
    ) THEN
      RAISE EXCEPTION 'Existing target account differs: %', item.code;
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.chart_of_accounts a
      WHERE a.code=item.code AND a.company_id<>item.company_id
    ) THEN
      RAISE EXCEPTION 'Target code already belongs to another company: %', item.code;
    END IF;
  END LOOP;

  INSERT INTO public.chart_of_accounts(company_id,code,name,account_type,is_active)
  VALUES
    (5,'4-1021-ER','Pendapatan Sewa Tenant ER','pendapatan',true),
    (5,'2-1020-ER','PPN Keluaran ER','liability',true),
    (1,'2-1020-CST','PPN Keluaran CST','liability',true)
  ON CONFLICT (company_id,code) DO NOTHING;
  GET DIAGNOSTICS new_count=ROW_COUNT;

  -- Keep the old ID/code/name, never delete a ledger or alter historical references.
  UPDATE public.chart_of_accounts SET is_active=false
    WHERE id=legacy_id AND is_active IS TRUE;
  GET DIAGNOSTICS retired_count=ROW_COUNT;

  IF (SELECT count(*) FROM public.chart_of_accounts WHERE company_id=5 AND is_active IS TRUE
      AND (code LIKE '4-1021-%' OR code LIKE '4-1025-%'
        OR (code='4-1010-ERA' AND name='Pendapatan Sewa Tenant'))) <> 1
     OR (SELECT count(*) FROM public.chart_of_accounts WHERE company_id=5
         AND code='4-1021-ER' AND is_active IS TRUE) <> 1
     OR (SELECT count(*) FROM public.chart_of_accounts WHERE company_id=5
         AND code='2-1020-ER' AND is_active IS TRUE) <> 1
     OR (SELECT count(*) FROM public.chart_of_accounts WHERE company_id=1
         AND code='2-1020-CST' AND is_active IS TRUE) <> 1
     OR NOT EXISTS (SELECT 1 FROM public.chart_of_accounts WHERE id=legacy_id AND is_active IS FALSE) THEN
    RAISE EXCEPTION 'Canonical mapping postcondition failed';
  END IF;

  RAISE NOTICE 'LOCAL_DEV_COA_RECONCILIATION: inserted=%, legacy_deactivated=%', new_count, retired_count;
END $$;
