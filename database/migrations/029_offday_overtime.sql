-- 029 — Monthly card: pay overtime for the hours worked on days off ONLY (decision of 2 Dec 2026).
--  * eq_rate_cards.overtime_scope: 'All' (every card that exists now) = the card pays overtime as before: every extra
--    hour when overtime_enabled = 1, none when 0. 'OffDays' (Monthly, with overtime_enabled = 1) = only the hours
--    worked on days off (weekly day off, day recorded as an official holiday); they first cover the missing hours of
--    the month, the rest is paid as overtime; extra hours of working days are not paid.
--  * overtime_enabled is not touched.
-- Additive only: nothing existing changes. Rollback (only while no card uses 'OffDays'):
-- database/migrations/rollback/029_offday_overtime.down.sql

ALTER TABLE eq_rate_cards
  ADD COLUMN overtime_scope ENUM('All','OffDays') NOT NULL DEFAULT 'All'
  COMMENT 'Monthly: All = every extra hour (as before); OffDays = only hours worked on days off, after covering missing hours'
  AFTER overtime_enabled;
