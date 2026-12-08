-- ============================================================================
-- SACRA — PostgreSQL least-privilege setup (ISS-039)
--
-- Creates three roles and moves the SACRA database objects under them:
--   owner_role    NOLOGIN  — owns every table/sequence (schema changes only via migrator)
--   migrator_role LOGIN    — runs migrations; acts as owner_role (SET role default)
--   app_role      LOGIN    — the API's runtime account: SELECT/INSERT/UPDATE/DELETE only.
--                            No DDL, no TRUNCATE, no ownership, no superuser powers.
--
-- Idempotent: safe to re-run. Passwords are NOT set here (set them interactively with
-- psql's \password so they never appear in files, shell history or logs).
--
-- Run as a superuser, connected to the TARGET database:
--   psql -v ON_ERROR_STOP=1 \
--        -v db=sacra -v owner_role=sacra_owner -v migrator_role=sacra_migrator -v app_role=sacra_app \
--        -d sacra -f scripts/db/least-privilege.sql
--   psql -d sacra -c '\password sacra_app'
--   psql -d sacra -c '\password sacra_migrator'
--
-- ⚠ PRODUCTION: take a pg_dump first and run only with the owner's explicit approval.
--   See docs/SECURITY_OPERATIONS.md §4 for the full procedure and rollback.
-- ============================================================================
\set ON_ERROR_STOP on

-- 1. Roles ---------------------------------------------------------------------
SELECT format('CREATE ROLE %I NOLOGIN', :'owner_role')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'owner_role') \gexec

SELECT format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT', :'migrator_role')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'migrator_role') \gexec

SELECT format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT 20', :'app_role')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_role') \gexec

-- Re-assert safe attributes in case the roles pre-existed with broader rights.
ALTER ROLE :"owner_role"    NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE :"migrator_role" NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE :"app_role"      NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

GRANT :"owner_role" TO :"migrator_role";
-- Objects created by migrations are owned by owner_role, not by the login account.
ALTER ROLE :"migrator_role" IN DATABASE :"db" SET role = :'owner_role';

-- 2. Database-level access: only SACRA's own roles may connect ------------------
REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE :"db" TO :"migrator_role";
GRANT CONNECT ON DATABASE :"db" TO :"app_role";

-- 3. Schema -------------------------------------------------------------------
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO :"owner_role";
GRANT USAGE ON SCHEMA public TO :"app_role";

-- 4. Ownership of existing objects -> owner_role
--    (ALTER TABLE also moves the sequences owned by its serial/identity columns)
SELECT format('ALTER TABLE public.%I OWNER TO %I', tablename, :'owner_role')
  FROM pg_tables WHERE schemaname = 'public' \gexec

SELECT format('ALTER SEQUENCE %s OWNER TO %I', c.oid::regclass, :'owner_role')
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind = 'S' AND n.nspname = 'public'
   AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('a', 'i')) \gexec

-- 5. Runtime privileges for the API -------------------------------------------
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO :"app_role";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"app_role";

-- Future tables/sequences created by migrations get the same runtime grants automatically.
ALTER DEFAULT PRIVILEGES FOR ROLE :"owner_role" IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app_role";
ALTER DEFAULT PRIVILEGES FOR ROLE :"owner_role" IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO :"app_role";

-- 6. Summary --------------------------------------------------------------------
SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolcanlogin
  FROM pg_roles WHERE rolname IN (:'owner_role', :'migrator_role', :'app_role') ORDER BY rolname;
