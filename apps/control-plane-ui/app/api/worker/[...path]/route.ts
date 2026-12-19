import { makeProxy } from '@/lib/proxy';

export const dynamic = 'force-dynamic';
export const { GET, POST, PUT, DELETE } = makeProxy('WORKER_URL', 'http://localhost:8085', '/', /^(parity|parity\/history|parity\/run|cdc|load\/(status|start|stop))$/);
