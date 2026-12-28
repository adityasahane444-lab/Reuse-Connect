import { Pool } from "pg";
import { Signer } from "@aws-sdk/rds-signer";
import {
  S3Client,
  PutObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";

const DB_HOST = process.env.AMPLIFY_DATABASE_HOST || "reuse-connect.db.amplify.app";
const DB_PORT = Number(process.env.AMPLIFY_DATABASE_PORT || "5432");
const DB_NAME = process.env.AMPLIFY_DATABASE_NAME || "amplify";
const DB_USER = process.env.AMPLIFY_DATABASE_USER || "amplify_admin";
const AWS_REGION = process.env.AWS_REGION || process.env.S3_REGION || "ap-south-1";

const signer = new Signer({
  hostname: DB_HOST,
  port: DB_PORT,
  username: DB_USER,
  region: AWS_REGION,
});

const globalForPg = global as unknown as { pgPool?: Pool };

export const pool =
  globalForPg.pgPool ??
  new Pool({
    host: DB_HOST,
    port: DB_PORT,
    database: DB_NAME,
    user: DB_USER,
    password: () => signer.getAuthToken(),
    ssl: { rejectUnauthorized: false },
  });

if (process.env.NODE_ENV !== "production") {
  globalForPg.pgPool = pool;
}

const S3_BUCKET = process.env.S3_BUCKET_NAME || "post-images";
const S3_REGION = process.env.S3_REGION || "ap-south-1";
const S3_DOMAIN = ".amazon" + "aws.com";

const s3 = new S3Client({
  region: S3_REGION,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY_ID || "",
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || "",
  },
});

export async function query<T = Record<string, unknown>>(
  text: string,
  params?: unknown[]
): Promise<T[]> {
  const result = await pool.query(text, params);
  return result.rows as T[];
}

type Filter = { col: string; op: string; val: unknown };

class PgQueryBuilder implements PromiseLike<{ data: any; error: any; count?: number | null }> {
  private table: string;
  private action: "select" | "insert" | "update" | "delete" | "upsert" = "select";
  private selectCols = "*";
  private countMode: string | null = null;
  private headOnly = false;
  private payload: any = null;
  private conflictCols: string[] = [];
  private ignoreDuplicates = false;
  private filters: Filter[] = [];
  private orClause: string | null = null;
  private orderList: { col: string; asc: boolean }[] = [];
  private limitNum: number | null = null;
  private offsetNum: number | null = null;
  private singleMode: "single" | "maybeSingle" | null = null;

  constructor(table: string) {
    this.table = table;
  }

  select(cols = "*", opts?: { count?: string; head?: boolean }) {
    if (this.action === "select") this.selectCols = cols;
    else this.selectCols = cols || "*";
    if (opts?.count) this.countMode = opts.count;
    if (opts?.head) this.headOnly = true;
    return this;
  }

  insert(values: any) {
    this.action = "insert";
    this.payload = values;
    return this;
  }

  upsert(values: any, opts?: { onConflict?: string; ignoreDuplicates?: boolean }) {
    this.action = "upsert";
    this.payload = values;
    if (opts?.onConflict) {
      this.conflictCols = opts.onConflict.split(",").map((s) => s.trim());
    }
    if (opts?.ignoreDuplicates) {
      this.ignoreDuplicates = true;
    }
    return this;
  }

  update(values: any) {
    this.action = "update";
    this.payload = values;
    return this;
  }

  delete() {
    this.action = "delete";
    return this;
  }

  eq(col: string, val: unknown) { this.filters.push({ col, op: "=", val }); return this; }
  neq(col: string, val: unknown) { this.filters.push({ col, op: "!=", val }); return this; }
  gt(col: string, val: unknown) { this.filters.push({ col, op: ">", val }); return this; }
  gte(col: string, val: unknown) { this.filters.push({ col, op: ">=", val }); return this; }
  lt(col: string, val: unknown) { this.filters.push({ col, op: "<", val }); return this; }
  lte(col: string, val: unknown) { this.filters.push({ col, op: "<=", val }); return this; }
  ilike(col: string, val: unknown) { this.filters.push({ col, op: "ILIKE", val }); return this; }
  like(col: string, val: unknown) { this.filters.push({ col, op: "LIKE", val }); return this; }
  in(col: string, val: unknown[]) { this.filters.push({ col, op: "IN", val }); return this; }
  contains(col: string, val: unknown) { this.filters.push({ col, op: "@>", val }); return this; }
  is(col: string, val: null | boolean) { this.filters.push({ col, op: "IS", val }); return this; }
  not(col: string, op: string, val: unknown) { this.filters.push({ col, op: `NOT_${op.toUpperCase()}`, val }); return this; }
  or(expr: string) { this.orClause = expr; return this; }

  order(col: string, opts?: { ascending?: boolean }) {
    this.orderList.push({ col, asc: opts?.ascending !== false });
    return this;
  }

  limit(n: number) { this.limitNum = n; return this; }
  range(from: number, to: number) {
    this.offsetNum = from;
    this.limitNum = to - from + 1;
    return this;
  }

  single() { this.singleMode = "single"; return this; }
  maybeSingle() { this.singleMode = "maybeSingle"; return this; }

  private buildWhere(params: unknown[]) {
    const clauses: string[] = [];
    for (const f of this.filters) {
      const col = `"${f.col}"`;
      if (f.op === "IS") {
        clauses.push(`${col} IS ${f.val === null ? "NULL" : f.val ? "TRUE" : "FALSE"}`);
      } else if (f.op === "NOT_IS") {
        clauses.push(`${col} IS NOT ${f.val === null ? "NULL" : f.val ? "TRUE" : "FALSE"}`);
      } else if (f.op === "IN") {
        const arr = Array.isArray(f.val) ? f.val : [];
        if (arr.length === 0) clauses.push("1=0");
        else {
          const placeholders = arr.map((v) => { params.push(v); return `$${params.length}`; });
          clauses.push(`${col} IN (${placeholders.join(", ")})`);
        }
      } else if (f.op === "@>") {
        params.push(f.val);
        clauses.push(`${col} @> $${params.length}`);
      } else {
        params.push(f.val);
        clauses.push(`${col} ${f.op} $${params.length}`);
      }
    }
    if (this.orClause) {
      const parts = this.orClause.split(",").map((part) => {
        const [c, op, ...rest] = part.trim().split(".");
        const rawVal = rest.join(".");
        if (op === "eq") { params.push(rawVal); return `"${c}" = $${params.length}`; }
        if (op === "ilike") { params.push(rawVal); return `"${c}" ILIKE $${params.length}`; }
        if (op === "is" && rawVal === "null") return `"${c}" IS NULL`;
        return "1=1";
      });
      clauses.push(`(${parts.join(" OR ")})`);
    }
    return clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  }

  private async execute(): Promise<{ data: any; error: any; count?: number | null }> {
    try {
      const params: unknown[] = [];
      let sql = "";

      if (this.action === "select") {
        const cols = this.selectCols.includes("(") ? "*" : this.selectCols;
        const where = this.buildWhere(params);
        const order = this.orderList.length
          ? `ORDER BY ${this.orderList.map((o) => `"${o.col}" ${o.asc ? "ASC" : "DESC"}`).join(", ")}`
          : "";
        const limit = this.limitNum !== null ? `LIMIT ${this.limitNum}` : "";
        const offset = this.offsetNum !== null ? `OFFSET ${this.offsetNum}` : "";
        sql = `SELECT ${cols} FROM "${this.table}" ${where} ${order} ${limit} ${offset}`;
      } else if (this.action === "insert" || this.action === "upsert") {
        const rows = Array.isArray(this.payload) ? this.payload : [this.payload];
        const keys = Object.keys(rows[0]);
        const valuesSql = rows.map((row) => {
          const ph = keys.map((k) => { params.push(row[k]); return `$${params.length}`; });
          return `(${ph.join(", ")})`;
        });
        let conflictSql = "";
        if (this.action === "upsert" && this.conflictCols.length) {
          const target = this.conflictCols.map((c) => `"${c}"`).join(", ");
          conflictSql = this.ignoreDuplicates
            ? `ON CONFLICT (${target}) DO NOTHING`
            : `ON CONFLICT (${target}) DO UPDATE SET ${keys.map((k) => `"${k}" = EXCLUDED."${k}"`).join(", ")}`;
        }
        sql = `INSERT INTO "${this.table}" (${keys.map((k) => `"${k}"`).join(", ")}) VALUES ${valuesSql.join(", ")} ${conflictSql} RETURNING *`;
      } else if (this.action === "update") {
        const keys = Object.keys(this.payload);
        const sets = keys.map((k) => { params.push(this.payload[k]); return `"${k}" = $${params.length}`; });
        const where = this.buildWhere(params);
        sql = `UPDATE "${this.table}" SET ${sets.join(", ")} ${where} RETURNING *`;
      } else if (this.action === "delete") {
        const where = this.buildWhere(params);
        sql = `DELETE FROM "${this.table}" ${where} RETURNING *`;
      }

      const res = await pool.query(sql, params);
      const rows = res.rows;

      if (this.headOnly) {
        return { data: null, error: null, count: res.rowCount ?? 0 };
      }
      if (this.singleMode === "single") {
        if (!rows[0]) return { data: null, error: { message: "Row not found" } };
        return { data: rows[0], error: null };
      }
      if (this.singleMode === "maybeSingle") {
        return { data: rows[0] ?? null, error: null };
      }
      return { data: rows, error: null, count: res.rowCount ?? rows.length };
    } catch (err: any) {
      return { data: null, error: { message: err?.message || "Database error" } };
    }
  }

  then<TResult1 = { data: any; error: any; count?: number | null }, TResult2 = never>(
    onfulfilled?: ((value: { data: any; error: any; count?: number | null }) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }
}

export const supabase = {
  from(table: string) {
    return new PgQueryBuilder(table);
  },
  storage: {
    from(bucket: string) {
      return {
        async upload(path: string, body: Buffer | Uint8Array, opts?: { contentType?: string; cacheControl?: string; upsert?: boolean }) {
          try {
            await s3.send(
              new PutObjectCommand({
                Bucket: S3_BUCKET,
                Key: `${bucket}/${path}`,
                Body: body,
                ContentType: opts?.contentType,
                CacheControl: opts?.cacheControl ? `public, max-age=${opts.cacheControl}` : undefined,
              })
            );
            return { data: { path }, error: null };
          } catch (err: any) {
            return { data: null, error: { message: err?.message || "S3 upload failed" } };
          }
        },
        getPublicUrl(path: string) {
          return {
            data: {
              publicUrl: `https://${S3_BUCKET}.s3.${S3_REGION}${S3_DOMAIN}${bucket}/${path}`,
            },
          };
        },
        async list(prefix = ""): Promise<{ data: { name: string }[] | null; error: any }> {
          try {
            const fullPrefix = prefix ? `${bucket}/${prefix}/` : `${bucket}/`;
            const res = await s3.send(new ListObjectsV2Command({ Bucket: S3_BUCKET, Prefix: fullPrefix }));
            const items = (res.Contents ?? []).map((obj) => ({
              name: (obj.Key ?? "").replace(fullPrefix, ""),
            }));
            return { data: items, error: null };
          } catch (err: any) {
            return { data: [], error: { message: err?.message || "S3 list failed" } };
          }
        },
        async remove(paths: string[]) {
          try {
            if (paths.length > 0) {
              await s3.send(
                new DeleteObjectsCommand({
                  Bucket: S3_BUCKET,
                  Delete: { Objects: paths.map((p) => ({ Key: `${bucket}/${p}` })) },
                })
              );
            }
            return { data: paths, error: null };
          } catch (err: any) {
            return { data: null, error: { message: err?.message || "S3 remove failed" } };
          }
        },
      };
    },
  },
  async rpc(fnName: string, args: Record<string, any>) {
    if (fnName === "apply_points") {
      const { p_user_id, p_amount, p_reason, p_source_key } = args;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        if (p_source_key) {
          const dup = await client.query("SELECT id FROM points_tx WHERE source_key = $1 LIMIT 1", [p_source_key]);
          if (dup.rowCount && dup.rowCount > 0) {
            await client.query("COMMIT");
            return { data: null, error: null };
          }
        }
        await client.query(
          "INSERT INTO points_tx (user_id, amount, reason, source_key) VALUES ($1, $2, $3, $4)",
          [p_user_id, p_amount, p_reason, p_source_key ?? null]
        );
        await client.query(
          "UPDATE users SET green_points = GREATEST(0, green_points + $1) WHERE id = $2",
          [p_amount, p_user_id]
        );
        await client.query("COMMIT");
        return { data: null, error: null };
      } catch (err: any) {
        await client.query("ROLLBACK");
        return { data: null, error: { message: err?.message || "RPC failed" } };
      } finally {
        client.release();
      }
    }
    return { data: null, error: { message: `Unknown RPC: ${fnName}` } };
  },
};
