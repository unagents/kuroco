/** 実行時スキーマ検証の結果型と、依存なしの検証ヘルパ。 */
export interface SchemaIssue {
  /** 例: `models[0].id` */
  path: string
  code: string
  message: string
}

export type Validation<T> = { ok: true; value: T } | { ok: false; issues: SchemaIssue[] }

export type JsonObject = { [key: string]: unknown }

export class IssueCollector {
  readonly issues: SchemaIssue[] = []
  add(path: string, code: string, message: string): void {
    this.issues.push({ path, code, message })
  }
  done<T>(value: () => T): Validation<T> {
    return this.issues.length === 0 ? { ok: true, value: value() } : { ok: false, issues: this.issues }
  }
}

export function isObject(v: unknown): v is JsonObject {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const proto: unknown = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/** 既知キー以外を拒否する（未知フィールドの黙認をしない）。 */
export function rejectUnknownKeys(c: IssueCollector, path: string, o: JsonObject, known: readonly string[]): void {
  for (const k of Object.keys(o)) {
    if (!known.includes(k)) c.add(join(path, k), 'unknown_key', `unknown key: ${k}`)
  }
}

export function join(path: string, key: string | number): string {
  if (typeof key === 'number') return `${path}[${key}]`
  return path === '' ? key : `${path}.${key}`
}

export function reqString(c: IssueCollector, path: string, o: JsonObject, key: string): string | undefined {
  const v = o[key]
  if (v === undefined) { c.add(join(path, key), 'required', `${key} is required`); return undefined }
  if (typeof v !== 'string' || v.length === 0) { c.add(join(path, key), 'type', `${key} must be a non-empty string`); return undefined }
  return v
}

export function reqBoolean(c: IssueCollector, path: string, o: JsonObject, key: string): boolean | undefined {
  const v = o[key]
  if (v === undefined) { c.add(join(path, key), 'required', `${key} is required`); return undefined }
  if (typeof v !== 'boolean') { c.add(join(path, key), 'type', `${key} must be a boolean`); return undefined }
  return v
}

export function reqArray(c: IssueCollector, path: string, o: JsonObject, key: string): unknown[] | undefined {
  const v = o[key]
  if (v === undefined) { c.add(join(path, key), 'required', `${key} is required`); return undefined }
  if (!Array.isArray(v)) { c.add(join(path, key), 'type', `${key} must be an array`); return undefined }
  return v
}

export function reqObject(c: IssueCollector, path: string, o: JsonObject, key: string): JsonObject | undefined {
  const v = o[key]
  if (v === undefined) { c.add(join(path, key), 'required', `${key} is required`); return undefined }
  if (!isObject(v)) { c.add(join(path, key), 'type', `${key} must be an object`); return undefined }
  return v
}

export function checkSchemaVersion(c: IssueCollector, o: JsonObject, expected: number): void {
  if (o['schemaVersion'] !== expected) {
    c.add('schemaVersion', 'schema_version', `schemaVersion must be ${expected}`)
  }
}
