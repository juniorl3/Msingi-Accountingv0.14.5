# Windows acceptance test — Msingi Accounting v0.14.5

Run on Windows 10 and Windows 11. **Use a COPY of real data; do not replace a production database until every section passes.** Record the date, the PC, the Msingi version (Settings > About) and Pass/Fail for each line. Any failure: keep the message, a photo of the screen and the log in `Desktop\Msingi-Accounting-Installer\logs`.

## A. Clean install
1. On a PC with no Msingi, run the installer. Start Msingi, create the owner, add one item, make one cash sale. **Pass:** no error, receipt/total correct.
2. Open Compare, reconcile & checks > Ledger posting checks. **Pass:** every check OK, including "Database connection is healthy" (journal mode `wal`, one connection, 0 resets).

## B. Upgrade keeps data
1. Install the previous version, enter test data (items, a sale, a supplier bill, an employee).
2. Make a backup (Settings > Backup). Install v0.14.5 over it. **Pass:** all data present, totals unchanged, integrity checks OK.
3. Restore the backup from step 2. **Pass:** data matches the backup; app starts normally.

## C. Concurrent and repeated actions
1. Open Quick sale, add an item, double-click **Complete sale** quickly. **Pass:** one sale only.
2. Import an items CSV with quantities; import the same file again straight away. **Pass:** quantities are not doubled; the dialog lists items skipped.
3. Start Msingi a second time while it is open. **Pass:** the first window comes to the front; no second window.
4. Make 20 sales one after another, then open Ledger posting checks. **Pass:** no "database is busy" message at any point; "resets" is 0, or low and explained (note the count).

## D. Interruption and recovery
1. Start an import of a large file (500+ rows). While it runs, end Msingi in Task Manager. Start Msingi again. **Pass:** it opens; either all rows are imported or none; checks are OK.
2. Switch the PC to sleep while Msingi is open; wake it; make a sale. **Pass:** the sale saves.
3. With Msingi open, copy the database folder to a USB stick (a backup copy). **Pass:** Msingi keeps working.

## E. Security software and folders
1. Run a full antivirus scan while making sales. **Pass:** no busy error (a brief wait is acceptable).
2. Confirm the database folder is not inside OneDrive or another synced folder.

## F. Screen
1. At 100%, 125% and 150% display scaling check Quick sale: **Complete sale**, **Hold sale** and the bottom menu items are reachable; the payment panel moves under the sale list on narrow windows.

## Sign-off
All of A–F pass on both Windows versions: _____ (name, date). If any line fails, do not certify.
