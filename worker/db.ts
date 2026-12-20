export interface D1Result<T = Record<string, unknown>> { results: T[]; success: boolean }
export interface D1Prepared {
  bind(...values: unknown[]): D1Prepared;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<unknown>;
}
export interface D1DatabaseLike {
  prepare(sql: string): D1Prepared;
  batch(statements: D1Prepared[]): Promise<unknown>;
}
export interface Env {
  DB: D1DatabaseLike;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  ENVIRONMENT?: string;
  ALLOWED_EMAIL?: string;
}
export const newId = (): string => crypto.randomUUID();
export async function all<T = Record<string, unknown>>(db: D1DatabaseLike, sql: string, ...binds: unknown[]): Promise<T[]> {
  const res = await db.prepare(sql).bind(...binds).all<T>();
  return res.results;
}
export async function first<T = Record<string, unknown>>(db: D1DatabaseLike, sql: string, ...binds: unknown[]): Promise<T | null> {
  return db.prepare(sql).bind(...binds).first<T>();
}
export async function run(db: D1DatabaseLike, sql: string, ...binds: unknown[]): Promise<void> {
  await db.prepare(sql).bind(...binds).run();
}
