import { makeProxy } from '@/lib/proxy';

export const dynamic = 'force-dynamic';
export const { GET, POST, PUT, DELETE } = makeProxy('ROUTER_URL', 'http://localhost:8080', '/admin/', /^(config(\/\w+)?|stats|diffs|events|breaker\/reset)$/);
