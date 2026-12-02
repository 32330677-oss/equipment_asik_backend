-- Rollback of 029_offday_overtime.sql. ONLY while no rate card uses overtime_scope = 'OffDays': the code before 029
-- would pay every extra hour of such a card. Refuses to run (a duplicate-key error stops it before any change) otherwise.
DROP TEMPORARY TABLE IF EXISTS _rb029_guard;
CREATE TEMPORARY TABLE _rb029_guard (k INT PRIMARY KEY);
INSERT INTO _rb029_guard VALUES (1);
INSERT INTO _rb029_guard SELECT 1 FROM eq_rate_cards WHERE overtime_scope <> 'All' LIMIT 1;
DROP TEMPORARY TABLE _rb029_guard;

ALTER TABLE eq_rate_cards DROP COLUMN overtime_scope;
DELETE FROM schema_migrations WHERE filename = '029_offday_overtime.sql';
