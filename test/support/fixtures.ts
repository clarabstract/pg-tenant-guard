import { ROLES } from './cluster.ts';

export const TENANT_A = '0195d6f2-0000-7000-8000-00000000000a';
export const TENANT_B = '0195d6f2-0000-7000-8000-00000000000b';
export const USER_1 = '0195d6f2-0000-7000-8000-000000000001';
export const USER_2 = '0195d6f2-0000-7000-8000-000000000002';

const TENANT = "current_setting('app.tenant_id')::uuid";

/** A tenant table written the way the framework's generated SQL will be. */
export const NOTE_TABLE = `
CREATE TABLE note (
  tenant_id uuid NOT NULL DEFAULT ${TENANT},
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  body text NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, body)
);
ALTER TABLE note ENABLE ROW LEVEL SECURITY;
ALTER TABLE note FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON note AS RESTRICTIVE USING (tenant_id = ${TENANT});
CREATE POLICY anyone_inside ON note USING (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON note TO ${ROLES.service};

-- A child that can only point at a parent in its own tenant.
CREATE TABLE note_tag (
  tenant_id uuid NOT NULL DEFAULT ${TENANT},
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  note_id uuid NOT NULL,
  tag text NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, note_id) REFERENCES note (tenant_id, id) ON DELETE CASCADE
);
ALTER TABLE note_tag ENABLE ROW LEVEL SECURITY;
ALTER TABLE note_tag FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON note_tag AS RESTRICTIVE USING (tenant_id = ${TENANT}) WITH CHECK (tenant_id = ${TENANT});
CREATE POLICY anyone_inside ON note_tag USING (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON note_tag TO ${ROLES.service};

-- A global table: no tenant, referenced by tenant tables, referencing none.
CREATE TABLE colour (code text PRIMARY KEY);
GRANT SELECT ON colour TO ${ROLES.service};

-- A view that runs with its caller's rights.
CREATE VIEW note_view WITH (security_invoker = true) AS SELECT id, body FROM note;
GRANT SELECT ON note_view TO ${ROLES.service};
`;

/** The policies a shared table needs, with the roles that may insert, update and delete. */
export function sharedPolicies(table: string, may: { insert: string; update?: string; delete?: string }): string {
  const allowed = (roles: string) => (roles === 'everyone' ? 'true' : `string_to_array(current_setting('app.roles'), ',') && array[${roles}]`);
  return `
ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
CREATE POLICY anyone_reads ON ${table} FOR SELECT USING (true);
CREATE POLICY may_insert ON ${table} FOR INSERT WITH CHECK (${allowed(may.insert)});
${may.update ? `CREATE POLICY may_update ON ${table} FOR UPDATE USING (${allowed(may.update)});` : ''}
${may.delete ? `CREATE POLICY may_delete ON ${table} FOR DELETE USING (${allowed(may.delete)});` : ''}
GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO ${ROLES.service};`;
}

/**
 * A table with an access rule finer than the tenant, added without touching
 * any query: the permissive policy reads the user and roles the guard sets.
 */
export const PRIVATE_NOTE_TABLE = `
CREATE TABLE private_note (
  tenant_id uuid NOT NULL DEFAULT ${TENANT},
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL DEFAULT current_setting('app.user_id')::uuid,
  body text NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
ALTER TABLE private_note ENABLE ROW LEVEL SECURITY;
ALTER TABLE private_note FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON private_note AS RESTRICTIVE USING (tenant_id = ${TENANT});
CREATE POLICY owner_or_admin ON private_note
  USING (owner_id = current_setting('app.user_id')::uuid
         OR 'ADMIN' = ANY (string_to_array(current_setting('app.roles'), ',')));
GRANT SELECT, INSERT, UPDATE, DELETE ON private_note TO ${ROLES.service};
`;
