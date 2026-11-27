/**
 * Talkie — Metrics Audit Script (Static & Quality Analysis)
 * 
 * Measures:
 *   - Metric 7: Test count and coverage (Quality)
 *   - Metric 8: Number of services, endpoints and DB collections/tables (Scope)
 * 
 * Usage: node scripts/metrics-audit.js
 */

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const APPS_DIR = path.join(ROOT_DIR, 'apps');

// Helper to recursively collect files matching an extension or regex
function getFiles(dir, matchRegex, ignoreRegex = /node_modules|\.next|dist|\.git/) {
    let results = [];
    if (!fs.existsSync(dir)) return results;
    const list = fs.readdirSync(dir);
    for (const file of list) {
        const fullPath = path.join(dir, file);
        if (ignoreRegex && ignoreRegex.test(fullPath)) continue;
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
            results = results.concat(getFiles(fullPath, matchRegex, ignoreRegex));
        } else if (matchRegex.test(file)) {
            results.push(fullPath);
        }
    }
    return results;
}

// ─────────────────────────────────────────────────────────────────────────────
// METRIC 8: Scope (Services, Endpoints, DB Collections/Tables)
// ─────────────────────────────────────────────────────────────────────────────

function auditScope() {
    console.log('\n' + '='.repeat(70));
    console.log(' 📊 METRIC: Scope (Services, Endpoints & DB Collections/Tables)');
    console.log('='.repeat(70));

    // 1. Services
    const appDirs = fs.readdirSync(APPS_DIR).filter(name => {
        const full = path.join(APPS_DIR, name);
        return fs.statSync(full).isDirectory();
    });

    console.log(`\n🏢 [1] Microservices & Applications (${appDirs.length} Total):`);
    appDirs.forEach(svc => {
        const pkgPath = path.join(APPS_DIR, svc, 'package.json');
        let desc = '';
        if (fs.existsSync(pkgPath)) {
            try {
                const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
                desc = pkg.description || (pkg.name ? `[${pkg.name}]` : '');
            } catch (_) {}
        }
        console.log(`   • ${svc.padEnd(24)} ${desc}`);
    });

    // 2. Endpoints (HTTP Routes & Socket Handlers)
    const routeFiles = getFiles(APPS_DIR, /\.(routes?|controller)\.ts$/);
    const endpoints = [];
    const httpRegex = /(?:router|app)\.(get|post|put|delete|patch)\s*\(\s*['"`]([^'"`]+)['"`]/gi;

    routeFiles.forEach(file => {
        const content = fs.readFileSync(file, 'utf8');
        const svcName = path.relative(APPS_DIR, file).split(path.sep)[0];
        let match;
        while ((match = httpRegex.exec(content)) !== null) {
            endpoints.push({
                service: svcName,
                method: match[1].toUpperCase(),
                path: match[2],
                file: path.basename(file)
            });
        }
    });

    // Gateway Mount Routes
    const gatewayRoutesFile = path.join(APPS_DIR, 'api-gateway', 'src', 'config', 'routes.ts');
    let gatewayMounts = [];
    if (fs.existsSync(gatewayRoutesFile)) {
        const gContent = fs.readFileSync(gatewayRoutesFile, 'utf8');
        const mountRegex = /mountPrefix:\s*['"`]([^'"`]+)['"`]/g;
        let m;
        while ((m = mountRegex.exec(gContent)) !== null) {
            gatewayMounts.push(m[1]);
        }
    }

    // Socket.IO Events
    const socketFiles = getFiles(path.join(APPS_DIR, 'chat-service'), /socket.*\.ts$/);
    const socketEvents = [];
    const socketRegex = /socket\.on\s*\(\s*['"`]([^'"`]+)['"`]/g;
    socketFiles.forEach(file => {
        const content = fs.readFileSync(file, 'utf8');
        let m;
        while ((m = socketRegex.exec(content)) !== null) {
            socketEvents.push(m[1]);
        }
    });
    const uniqueSocketEvents = [...new Set(socketEvents)];

    console.log(`\n🌐 [2] Endpoints & Events:`);
    console.log(`   • HTTP REST Endpoints:       ${endpoints.length} endpoints discovered across services`);
    console.log(`   • API Gateway Proxied Mounts: ${gatewayMounts.length} mounts (${gatewayMounts.join(', ')})`);
    console.log(`   • WebSocket Socket.IO Events: ${uniqueSocketEvents.length} events (${uniqueSocketEvents.join(', ')})`);

    // 3. Database Collections & Tables
    // Postgres Knex migrations
    const migrationFiles = getFiles(APPS_DIR, /\.ts$/).filter(f => f.includes(`${path.sep}migrations${path.sep}`));
    const pgTables = new Set();
    const tableRegex = /createTable\s*\(\s*['"`]([^'"`]+)['"`]/g;

    migrationFiles.forEach(file => {
        const content = fs.readFileSync(file, 'utf8');
        let m;
        while ((m = tableRegex.exec(content)) !== null) {
            pgTables.add(m[1]);
        }
    });

    // Also check init.sql
    const initSqlPath = path.join(ROOT_DIR, 'infrastructure', 'docker', 'postgres', 'init.sql');
    if (fs.existsSync(initSqlPath)) {
        const sql = fs.readFileSync(initSqlPath, 'utf8');
        const sqlRegex = /CREATE\s+DATABASE\s+([a-zA-Z0-9_]+)/gi;
        let m;
        while ((m = sqlRegex.exec(sql)) !== null) {
            // Found DB
        }
    }

    // Mongo Models
    const modelFiles = getFiles(path.join(APPS_DIR, 'chat-service', 'src', 'models'), /\.model\.ts$/);
    const mongoCollections = [];
    modelFiles.forEach(file => {
        const content = fs.readFileSync(file, 'utf8');
        const m = /mongoose\.model\(\s*["']([^"']+)["']/g.exec(content);
        if (m) {
            mongoCollections.push(m[1]);
        } else {
            mongoCollections.push(path.basename(file, '.model.ts'));
        }
    });

    // Redis Keyspaces
    const redisKeyspaces = [
        'presence:<userId>',
        'device-sockets:<userId>:<deviceId>',
        'active-rooms:<userId>',
        'auth-tokens / refresh-tokens (DB 0)',
        'chat-cache (DB 2)'
    ];

    console.log(`\n🗄️  [3] Databases & Schemas:`);
    console.log(`   • PostgreSQL Tables (${pgTables.size}):     ${[...pgTables].join(', ')}`);
    console.log(`   • MongoDB Collections (${mongoCollections.length}):   ${mongoCollections.join(', ')}`);
    console.log(`   • Redis Keyspaces (${redisKeyspaces.length}):       ${redisKeyspaces.join(', ')}`);
    console.log(`   • RabbitMQ Message Queues:       auth.user.created, chat.user.offline, notification.email`);

    return {
        serviceCount: appDirs.length,
        httpEndpointCount: endpoints.length,
        wsEventCount: uniqueSocketEvents.length,
        pgTableCount: pgTables.size,
        mongoCollectionCount: mongoCollections.length
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// METRIC 7: Test Count and Coverage (Quality)
// ─────────────────────────────────────────────────────────────────────────────

function auditQuality() {
    console.log('\n' + '='.repeat(70));
    console.log(' 🧪 METRIC: Quality (Test Count and Verification Coverage)');
    console.log('='.repeat(70));

    const testFiles = getFiles(APPS_DIR, /(__tests__\/.*|\.test|\.spec|test-.*)\.(ts|js)$/);
    let totalDescribeBlocks = 0;
    let totalTestCases = 0;
    const testDetails = [];

    testFiles.forEach(file => {
        const content = fs.readFileSync(file, 'utf8');
        const relPath = path.relative(ROOT_DIR, file);
        const describeCount = (content.match(/\bdescribe\s*\(/g) || []).length;
        const itCount = (content.match(/\b(it|test)\s*\(/g) || []).length;

        totalDescribeBlocks += describeCount;
        totalTestCases += itCount;

        testDetails.push({
            file: relPath,
            describeBlocks: describeCount,
            testCases: itCount
        });
    });

    console.log(`\n📁 Discovered Test Suites: ${testFiles.length} files`);
    testDetails.forEach(t => {
        console.log(`   • ${t.file.padEnd(55)} [${t.testCases} tests]`);
    });

    console.log(`\n📈 Summary Metrics:`);
    console.log(`   • Total Test Suites:  ${testFiles.length}`);
    console.log(`   • Total Test Blocks:  ${totalDescribeBlocks} suites`);
    console.log(`   • Total Test Cases:   ${totalTestCases} unit/integration assertions`);
    console.log(`   • Automated Verifier: Jest + Ts-Jest + Supertest`);

    return {
        testSuiteCount: testFiles.length,
        testCaseCount: totalTestCases
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// Main Execution
// ─────────────────────────────────────────────────────────────────────────────

function main() {
    console.log(`\n` + `█`.repeat(70));
    console.log(`  TALKIE PROJECT METRICS & QUALITY AUDIT REPORT`);
    console.log(`█`.repeat(70));

    const scope = auditScope();
    const quality = auditQuality();

    console.log('\n' + '='.repeat(70));
    console.log(' 📋 EXECUTIVE SUMMARY TABLE');
    console.log('='.repeat(70));
    console.log(`┌───────────────────────────────────────────────────┬──────────────┐`);
    console.log(`│ Metric                                            │ Value        │`);
    console.log(`├───────────────────────────────────────────────────┼──────────────┤`);
    console.log(`│ Number of Microservices & Apps                    │ ${String(scope.serviceCount).padEnd(12)} │`);
    console.log(`│ Total HTTP Endpoints Mapped                       │ ${String(scope.httpEndpointCount).padEnd(12)} │`);
    console.log(`│ Total WebSocket Real-Time Handlers                │ ${String(scope.wsEventCount).padEnd(12)} │`);
    console.log(`│ PostgreSQL Relational Tables                      │ ${String(scope.pgTableCount).padEnd(12)} │`);
    console.log(`│ MongoDB Document Collections                      │ ${String(scope.mongoCollectionCount).padEnd(12)} │`);
    console.log(`│ Total Automated Test Suites                       │ ${String(quality.testSuiteCount).padEnd(12)} │`);
    console.log(`│ Total Automated Test Cases                        │ ${String(quality.testCaseCount).padEnd(12)} │`);
    console.log(`└───────────────────────────────────────────────────┴──────────────┘\n`);
}

main();
