import dotenv from 'dotenv';
import { ensureSchema } from '../lib/sheets.js';
import { required } from '../lib/security.js';

dotenv.config({ path: ['.env.local', '.env'] });

if (process.env.CONFIRM_SHEETS_MIGRATION !== '1') {
  console.error('Migração pausada. Faça backup da planilha e execute com CONFIRM_SHEETS_MIGRATION=1.');
  process.exitCode = 1;
} else {
  // Validate that both identifiers exist without ever printing their values.
  required('GOOGLE_SHEET_ID');
  required('GOOGLE_SERVICE_ACCOUNT_JSON');
  try {
    await ensureSchema();
    console.log('Estrutura e migração concluídas.');
  } catch (error) {
    console.error('Migração não concluída:', error?.message || 'erro inesperado');
    process.exitCode = 1;
  }
}
