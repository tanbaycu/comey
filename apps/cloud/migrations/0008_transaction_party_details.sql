-- Store structured sender & receiver account numbers, names, and banks for detailed Web ledger views
ALTER TABLE transactions ADD COLUMN sender_account TEXT;
ALTER TABLE transactions ADD COLUMN receiver_account TEXT;
ALTER TABLE transactions ADD COLUMN receiver_name TEXT;
ALTER TABLE transactions ADD COLUMN receiver_bank TEXT;
