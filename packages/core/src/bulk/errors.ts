import { ValidationError } from "../domain/errors"

export type BulkFileErrorCode =
  | "BULK_ENCODING"
  | "BULK_MALFORMED"
  | "BULK_FILE_TOO_LARGE"
  | "BULK_ROW_TOO_LARGE"
  | "BULK_TOO_MANY_COLUMNS"
  | "BULK_TOO_MANY_ROWS"
  | "BULK_COLUMNS"

/** A file that is refused as a whole. The message names positions, never cell values. */
export class BulkFileError extends ValidationError {
  constructor(readonly bulkCode: BulkFileErrorCode, message: string, readonly row?: number) {
    super(row === undefined ? message : `${message} (row ${row})`)
  }
}
