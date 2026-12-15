# Upgrade fixtures (v1.18.1, v1.18.2, v1.18.3)

Each `.db` file was created by the real code of its release tag in this repository (`v1.18.1`, `v1.18.2`,
`v1.18.3`) with synthetic test data: an operator with a 400 GiB credit, active / expired / suspended / deleted
operator users, an owner user, traffic logs and (from v1.18.2) a usage archive row. The v1.18.1 fixture also has a
user orphaned by the old operator-deletion behaviour.

The matching `.db.key` file is the throwaway random `secret.key` that old data folder used, so the encrypted
credentials and subscription tokens in the fixture can be decrypted after the upgrade. These are test keys for
fake test data, not real secrets. The `.json` file records the values that the new code must preserve.
