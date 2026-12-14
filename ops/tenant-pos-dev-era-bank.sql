-- DEV only. Execute after Owner review using a transaction on the verified DEV connection.
-- This follows migration 0060, scoped to ERA. No payment is replayed.
DO $$
DECLARE
  era_id integer;
  debit_id integer;
BEGIN
  IF current_setting('cst.tenant_pos_dev', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'Explicit Tenant POS DEV session required';
  END IF;
  SELECT id INTO STRICT era_id FROM companies WHERE code='ERA' AND id=5;
  PERFORM pg_advisory_xact_lock(600, era_id);
  SELECT id INTO STRICT debit_id FROM chart_of_accounts
    WHERE company_id=era_id AND code='1-1001' AND name='Kas dan Bank';
  IF NOT EXISTS (SELECT 1 FROM accounting_journals WHERE company_id=era_id AND type='bank') THEN
    INSERT INTO accounting_journals(company_id, code, name, type, default_debit_account_id)
      VALUES(era_id,'BNK-ERA','Jurnal Bank ERA','bank',debit_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM accounting_journals WHERE company_id=era_id
    AND type='bank' AND code='BNK-ERA' AND default_debit_account_id=debit_id) THEN
    RAISE EXCEPTION 'Check existing ERA bank mapping';
  END IF;
END $$;
