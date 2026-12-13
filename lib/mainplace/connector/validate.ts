/**
 * Manifest-driven checks for values the hub sends: which fields may be written,
 * and basic per-FieldDef validation. Sites still run their own business rules
 * and may throw `ConnectorFailure("validation", ...)` with the same details shape.
 *
 * Per-field messages are Korean because the hub shows them next to the input.
 */
import type { FieldDef } from "./protocol.js";

/** `details` of a `validation` error. */
export interface ValidationDetails {
  fields: Record<string, string>;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function isEmpty(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "string" && value.trim() === "") ||
    (Array.isArray(value) && value.length === 0)
  );
}

function optionValues(field: FieldDef): string[] | null {
  if (!field.options) return null;
  return field.options.map((o) => (typeof o === "string" ? o : o.value));
}

function checkString(field: FieldDef, value: string): string | null {
  if (field.maxLength !== undefined && value.length > field.maxLength) {
    return `${field.maxLength}자 이하로 입력하세요`;
  }
  if (field.pattern !== undefined) {
    let re: RegExp | null = null;
    try {
      re = new RegExp(field.pattern);
    } catch {
      re = null; // a broken pattern in the manifest must not block edits
    }
    if (re && !re.test(value)) return "형식이 맞지 않습니다";
  }
  return null;
}

/** Returns an error message, or null when the (non-empty) value is acceptable. */
function checkValue(field: FieldDef, value: unknown): string | null {
  switch (field.type) {
    case "text":
    case "textarea":
    case "image":
      if (typeof value !== "string") return "글자로 입력하세요";
      return checkString(field, value);

    case "url": {
      if (typeof value !== "string") return "주소를 입력하세요";
      let ok = false;
      try {
        const u = new URL(value);
        ok = u.protocol === "http:" || u.protocol === "https:";
      } catch {
        ok = false;
      }
      if (!ok) return "http(s) 주소를 입력하세요";
      return checkString(field, value);
    }

    case "email":
      if (typeof value !== "string" || !EMAIL_RE.test(value)) return "이메일 주소를 입력하세요";
      return checkString(field, value);

    case "emails": {
      const list = typeof value === "string" ? value.split(/[,\n;]/).map((s) => s.trim()).filter(Boolean) : value;
      if (!Array.isArray(list) || list.some((v) => typeof v !== "string" || !EMAIL_RE.test(v))) {
        return "이메일 주소 목록을 입력하세요";
      }
      return null;
    }

    case "number":
    case "money":
      if (typeof value !== "number" || !Number.isFinite(value)) return "숫자를 입력하세요";
      if (field.min !== undefined && value < field.min) return `${field.min} 이상이어야 합니다`;
      if (field.max !== undefined && value > field.max) return `${field.max} 이하여야 합니다`;
      return null;

    case "boolean":
      return typeof value === "boolean" ? null : "예/아니오 값이어야 합니다";

    case "select": {
      if (typeof value !== "string") return "목록에서 고르세요";
      const options = optionValues(field);
      if (options && !options.includes(value)) return "목록에 없는 값입니다";
      return null;
    }

    case "multiselect": {
      if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) return "목록에서 고르세요";
      const options = optionValues(field);
      if (options && value.some((v) => !options.includes(v as string))) return "목록에 없는 값입니다";
      return null;
    }

    case "date":
      return typeof value === "string" && DATE_RE.test(value) ? null : "날짜 형식(YYYY-MM-DD)이 아닙니다";

    case "month":
      return typeof value === "string" && MONTH_RE.test(value) ? null : "월 형식(YYYY-MM)이 아닙니다";

    case "datetime":
      return typeof value === "string" && /^\d{4}-\d{2}-\d{2}[T ]/.test(value) && !Number.isNaN(Date.parse(value))
        ? null
        : "날짜·시간 형식이 아닙니다";

    case "json":
      return null;

    default:
      // Field type from a newer protocol: accept, the site handler decides.
      return null;
  }
}

/**
 * Keys in `values` the hub may not write: not declared, or declared readonly.
 */
export function findForbiddenFields(fields: FieldDef[], values: Record<string, unknown>): string[] {
  const byKey = new Map(fields.map((f) => [f.key, f]));
  return Object.keys(values).filter((key) => {
    const field = byKey.get(key);
    return !field || field.readonly === true;
  });
}

/**
 * Validates `values` against the field definitions.
 * - mode "create": every required writable field must be present.
 * - mode "partial": only the fields present are checked (update, action params).
 * Keys without a FieldDef are reported as unknown.
 */
export function validateValues(
  fields: FieldDef[],
  values: Record<string, unknown>,
  mode: "create" | "partial",
): ValidationDetails | null {
  const errors: Record<string, string> = {};
  const byKey = new Map(fields.map((f) => [f.key, f]));

  for (const key of Object.keys(values)) {
    if (!byKey.has(key)) errors[key] = "정의되지 않은 항목입니다";
  }

  for (const field of fields) {
    if (field.readonly) continue;
    const present = Object.prototype.hasOwnProperty.call(values, field.key);
    if (!present) {
      if (mode === "create" && field.required) errors[field.key] = "필수 항목입니다";
      continue;
    }
    const value = values[field.key];
    if (isEmpty(value)) {
      // null / "" clears an optional field.
      if (field.required) errors[field.key] = "필수 항목입니다";
      continue;
    }
    const message = checkValue(field, value);
    if (message) errors[field.key] = message;
  }

  return Object.keys(errors).length > 0 ? { fields: errors } : null;
}
