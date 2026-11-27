/**
 * Thin wrapper over the local Android module in modules/file-transfer.
 * Provides safe fallback methods when absent (tests, iOS, web).
 */
export * from '../../modules/file-transfer';
export { fileTransfer as default } from '../../modules/file-transfer';
