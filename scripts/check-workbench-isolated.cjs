// Run from the ERP root with node scripts/check-workbench-isolated.cjs.
// Only the disposable database is migrated. Identity and permissions use test doubles.
// Requires the local postgres:16-alpine image and a generated Prisma client.
const { execFileSync: run } = require('node:child_process'), fs = require('fs'), assert = require('node:assert/strict'), ts = require('typescript');
const docker = (args, input) => run('docker', args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, POSTGRES_PASSWORD: pass } }).trim();
const pass = require('crypto').randomBytes(24).toString('hex');
const host = process.env.DOCKER_HOST || docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
assert(host.startsWith('unix://'), 'Local Docker socket required');
const id = docker(['run', '--rm', '--pull=never', '-d', '--tmpfs', '/var/lib/postgresql/data', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD', 'postgres:16-alpine']);
let prisma;
(async () => {
    try {
        const port = docker(['port', id, '5432/tcp']).split(':').pop();
        assert(/^\d+$/.test(port));
        let ready = false;
        for (let i = 0; i < 60; i++) {
            try {
                docker(['exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']);
                ready = true;
                break;
            }
            catch {
                await new Promise(r => setTimeout(r, 250));
            }
        }
        assert(ready);
        const sql = s => docker(['exec', '-i', id, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-qAt'], s);
        prisma = new (require('@prisma/client').PrismaClient)({ datasourceUrl: 'postgresql://postgres:' + pass + '@127.0.0.1:' + port + '/postgres' });
        const load = (file, mocks = {}) => { const out = {}; new Function('require', 'exports', ts.transpile(fs.readFileSync(file, 'utf8'), { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }, file))(key => mocks[key] ?? require(key), out); return out; };
        let name = 'ops';
        const { NextRequest } = require('next/server');
        const routes = load('src/app/api/v1/workbench/items/route.ts', {
            '@/lib/prisma': { prisma: { user: { findUnique: async () => ({ isActive: true }) }, workbenchItem: prisma.workbenchItem, $transaction: prisma.$transaction.bind(prisma) } },
            '@/lib/permissions': { hasPermission: async () => true }, '@/lib/auth-unified': { getUserFromRequest: async () => ({ id: name }) },
            '@/lib/workbench': { resolveWorkbenchRoles: async () => ({ effective: name }) }, '@/lib/workbench-items': load('src/lib/workbench-items.ts'), '@/lib/api-response': load('src/lib/api-response.ts')
        });
        async function call(method, body, status = 200, query = '') {
            const res = await routes[method](new NextRequest('http://localhost/test' + query, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
            assert.equal(res.status, status);
            return (await res.json()).data;
        }
        const list = () => call('GET', undefined, 200, '?kind=AI');
        await call('GET', undefined, 503, '?kind=AI');
        sql(fs.readFileSync('prisma/migrations/20261215111000_workbench_items/migration.sql', 'utf8'));
        console.log('PostgreSQL migration OK');
        for (let i = 0; i < 12; i++)
            await call('POST', { title: 'test' + i, note: '', kind: 'AI' });
        await call('POST', { title: 'other', note: '', kind: 'PROJECT' });
        const initial = await list();
        assert.equal(initial.rows.length, 10);
        assert.equal(initial.hasMore, true);
        assert.equal(initial.counts.TODO, 12);
        assert.equal((await call('GET', undefined, 200, '?kind=AI&page=2')).rows.length, 2);
        let item = { title: 'changed', note: 'ok', status: 'DONE', id: initial.rows[0].id, version: 1 };
        name = 'finance';
        assert.equal((await list()).rows.length, 0);
        await call('PATCH', item, 409);
        name = 'ops';
        await call('PATCH', item);
        await call('PATCH', item, 409);
        name = 'owner';
        await call('PATCH', item, 403);
        assert.equal((await list()).counts.DONE, 1);
        console.log('Prisma + handlers: create, grouped totals, pagination, isolation, stale write, owner read-only OK');
    }
    finally {
        try {
            await prisma?.$disconnect();
        }
        finally {
            docker(['stop', '-t', '2', id]);
            console.log('temporary DB removed');
        }
    }
})().catch(e => { console.error(e.name, e.code ?? 'check failed', e instanceof assert.AssertionError ? e.message : ''); process.exitCode = 1; });
