/** Workflow Doctor uses the existing 25 MiB Host decoded-input budget. */
export const WORKFLOW_DOCTOR_MAX_BYTES = 25 * 1024 * 1024;
export const WORKFLOW_DOCTOR_SOURCE_TTL_MS = 3 * 60 * 1000;

export type WorkflowDoctorUpload = Readonly<{ filename: string } &
  ({ jsonText: string } | { dataBase64: string })>;

export interface WorkflowDoctorInput {
  readonly filename: string;
  readonly file?: File;
  readonly bytes?: Uint8Array;
  readonly dataBase64?: string;
  readonly jsonText?: string;
}

export function workflowDoctorTextFits(value: string): boolean {
  return value.length <= WORKFLOW_DOCTOR_MAX_BYTES &&
    new TextEncoder().encode(value).length <= WORKFLOW_DOCTOR_MAX_BYTES;
}

async function boundedBytes(input: WorkflowDoctorInput): Promise<Uint8Array> {
  if (input.file) {
    if (input.file.size <= 0 || input.file.size > WORKFLOW_DOCTOR_MAX_BYTES) throw Error('size');
    return new Uint8Array(await input.file.arrayBuffer());
  }
  if (!input.bytes || input.bytes.length === 0 || input.bytes.length > WORKFLOW_DOCTOR_MAX_BYTES) throw Error('size');
  return input.bytes.slice();
}

function base64Fits(encoded: string): boolean {
  if (encoded.length === 0 || encoded.length > 4 * Math.ceil(WORKFLOW_DOCTOR_MAX_BYTES / 3) ||
      encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return false;
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  return encoded.length * 3 / 4 - padding <= WORKFLOW_DOCTOR_MAX_BYTES;
}

/** Construct one bounded, immutable transport body. No upload is persisted or taken from a report. */
export async function makeWorkflowDoctorUpload(input: WorkflowDoctorInput): Promise<WorkflowDoctorUpload> {
  const filename = input.filename.trim();
  if (!filename || filename.length > 255 ||
      [input.file, input.bytes, input.dataBase64, input.jsonText].filter(v => v !== undefined).length !== 1) {
    throw Error('source');
  }
  if (typeof input.jsonText === 'string') {
    if (!workflowDoctorTextFits(input.jsonText) || !input.jsonText.trim()) throw Error('size');
    return { filename, jsonText: input.jsonText };
  }
  if (typeof input.dataBase64 === 'string') {
    if (!base64Fits(input.dataBase64)) throw Error('size');
    return { filename, dataBase64: input.dataBase64 };
  }
  const bytes = await boundedBytes(input);
  if (bytes.length === 0 || bytes.length > WORKFLOW_DOCTOR_MAX_BYTES) throw Error('size');
  const chunks: string[] = [];
  const chunkSize = 0x7ffe; // Divisible by three: only the final chunk may need padding.
  for (let start = 0; start < bytes.length; start += chunkSize) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(start, start + chunkSize))));
  }
  return { filename, dataBase64: chunks.join('') };
}
