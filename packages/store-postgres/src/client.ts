export type PostgresRow = Readonly<Record<string, unknown>>;

/** Trusted composition adapts a real PostgreSQL pool to this narrow boundary. */
export interface PostgresClient {
  query(
    statement: string,
    parameters: readonly unknown[],
  ): Promise<{ readonly rows: readonly PostgresRow[] }>;
  /** Must not throw. Discard clients with an unknown transaction state. */
  release(discard: boolean): void;
}

export interface PostgresPool {
  connect(): Promise<PostgresClient>;
}

export type PostgresStorageErrorCode =
  | "POSTGRES_STORAGE_FAILED"
  | "POSTGRES_COMMIT_UNKNOWN"
  | "POSTGRES_INVALID_RECORD"
  | "POSTGRES_SCHEMA_INCOMPATIBLE";

/** Never expose driver messages, connection settings, SQL or row payloads. */
export class PostgresStorageError extends Error {
  readonly retryable = false;

  constructor(readonly code: PostgresStorageErrorCode) {
    super(code);
    this.name = "PostgresStorageError";
  }
}

export async function query(
  client: PostgresClient,
  statement: string,
  parameters: readonly unknown[] = [],
): Promise<readonly PostgresRow[]> {
  try {
    const result = await client.query(statement, parameters);
    if (!Array.isArray(result.rows)) throw new Error("Invalid driver result");
    return result.rows;
  } catch {
    throw new PostgresStorageError("POSTGRES_STORAGE_FAILED");
  }
}

export async function withClient<T>(
  pool: PostgresPool,
  write: boolean,
  work: (client: PostgresClient) => Promise<T>,
): Promise<T> {
  let client: PostgresClient;
  try {
    client = await pool.connect();
  } catch {
    throw new PostgresStorageError("POSTGRES_STORAGE_FAILED");
  }

  let discard = false;
  let active = false;
  try {
    if (write) {
      await query(client, "BEGIN ISOLATION LEVEL READ COMMITTED");
      active = true;
    }
    const result = await work(client);
    if (write) {
      try {
        await query(client, "COMMIT");
        active = false;
      } catch {
        // A lost COMMIT response is not proof of rollback. Never retry here.
        active = false;
        discard = true;
        throw new PostgresStorageError("POSTGRES_COMMIT_UNKNOWN");
      }
    }
    return result;
  } catch (error) {
    if (active) {
      try {
        await query(client, "ROLLBACK");
      } catch {
        discard = true;
        throw new PostgresStorageError("POSTGRES_STORAGE_FAILED");
      }
    } else if (error instanceof PostgresStorageError) {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
