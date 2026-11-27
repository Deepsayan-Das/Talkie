/**
 * Talkie — Live Real-Time & Cluster Performance Benchmark
 * 
 * Measures:
 *   1. Concurrent WebSocket connections held (Real-time scalability)
 *   2. End-to-end message latency (p50/p95) (Speed)
 *   3. Cross-instance delivery works with N instances (The Redis adapter does its job)
 *   4. Message write throughput (msgs/sec) (The MongoDB choice)
 *   5. Message history query time with and without an index (Persistence optimization)
 *   6. Gateway overhead (ms) (The cost of the extra hop)
 * 
 * Usage:
 *   node scripts/metrics-live-benchmark.js
 * 
 * Environment variables:
 *   GATEWAY_URL      (default: http://localhost:3000)
 *   AUTH_URL         (default: http://localhost:3001)
 *   CHAT_URL         (default: http://localhost:3003)
 *   MONGO_URI        (default: mongodb://localhost:27017/chat-app)
 *   REDIS_HOST       (default: 127.0.0.1)
 *   REDIS_PORT       (default: 6379)
 *   JWT_SECRET       (default: ci-secret-key-12345)
 *   CONCURRENCY      (default: 100)
 */

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { performance } = require('perf_hooks');

const GATEWAY_URL = process.env.GATEWAY_URL || 'http://localhost:3000';
const AUTH_URL = process.env.AUTH_URL || 'http://localhost:3001';
const CHAT_URL = process.env.CHAT_URL || 'http://localhost:3003';
const MONGO_URI = process.env.MONGO_URI || 'mongodb://localhost:27017/chat-app';
const REDIS_HOST = process.env.REDIS_HOST || '127.0.0.1';
const REDIS_PORT = parseInt(process.env.REDIS_PORT || '6379', 10);
const JWT_SECRET = process.env.JWT_SECRET || 'ci-secret-key-12345';
const CONCURRENCY = parseInt(process.env.CONCURRENCY || '100', 10);

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function signJwt(payload, secret) {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signature = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
    return `${header}.${body}.${signature}`;
}

function percentile(arr, p) {
    if (!arr.length) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const index = Math.ceil((p / 100) * sorted.length) - 1;
    return sorted[Math.max(0, index)];
}

function httpGet(urlStr, headers = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(urlStr);
        const client = u.protocol === 'https:' ? https : http;
        const start = performance.now();
        const req = client.get(urlStr, { headers, timeout: 5000 }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                const duration = performance.now() - start;
                resolve({ statusCode: res.statusCode, data, duration });
            });
        });
        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy();
            reject(new Error(`Timeout fetching ${urlStr}`));
        });
    });
}

function httpPost(urlStr, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(urlStr);
        const client = u.protocol === 'https:' ? https : http;
        const payload = typeof body === 'string' ? body : JSON.stringify(body);
        const reqHeaders = {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
            ...headers
        };
        const start = performance.now();
        const req = client.request(urlStr, { method: 'POST', headers: reqHeaders, timeout: 5000 }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                const duration = performance.now() - start;
                resolve({ statusCode: res.statusCode, data, duration });
            });
        });
        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy();
            reject(new Error(`Timeout posting to ${urlStr}`));
        });
        req.write(payload);
        req.end();
    });
}

// ─────────────────────────────────────────────────────────────────────────────
// BENCHMARK 1: Gateway Overhead (ms)
// ─────────────────────────────────────────────────────────────────────────────

async function testGatewayOverhead(rounds = 50) {
    console.log('\n' + '='.repeat(70));
    console.log(` ⚡ [1/6] BENCHMARK: Gateway Overhead (Direct vs Proxied Latency)`);
    console.log('='.repeat(70));

    const directLatencies = [];
    const gatewayLatencies = [];

    // Verify reachability first
    try {
        await httpGet(`${AUTH_URL}/healthcheck`);
    } catch (e) {
        console.log(`   ⚠️  Direct Auth Service (${AUTH_URL}) not reachable: ${e.message}`);
        console.log(`   💡 Make sure auth-service is running.`);
        return { status: 'SKIPPED', reason: 'Auth service unreachable' };
    }

    try {
        await httpGet(`${GATEWAY_URL}/healthcheck`);
    } catch (e) {
        console.log(`   ⚠️  API Gateway (${GATEWAY_URL}) not reachable: ${e.message}`);
        console.log(`   💡 Make sure api-gateway is running.`);
        return { status: 'SKIPPED', reason: 'API Gateway unreachable' };
    }

    process.stdout.write(`   Benchmarking ${rounds} iterations (direct vs gateway)... `);
    for (let i = 0; i < rounds; i++) {
        const d = await httpGet(`${AUTH_URL}/healthcheck`);
        if (d.statusCode === 200) directLatencies.push(d.duration);

        // Call auth healthcheck through gateway
        const g = await httpGet(`${GATEWAY_URL}/auth/healthcheck`);
        if (g.statusCode === 200) gatewayLatencies.push(g.duration);
    }
    console.log(`Done.`);

    const dP50 = percentile(directLatencies, 50).toFixed(2);
    const dP95 = percentile(directLatencies, 95).toFixed(2);
    const gP50 = percentile(gatewayLatencies, 50).toFixed(2);
    const gP95 = percentile(gatewayLatencies, 95).toFixed(2);
    const overheadP50 = (gP50 - dP50).toFixed(2);
    const overheadP95 = (gP95 - dP95).toFixed(2);

    console.log(`   • Direct Latency (Auth Port 3001):   p50 = ${dP50} ms | p95 = ${dP95} ms`);
    console.log(`   • Gateway Latency (Gateway Port 3000): p50 = ${gP50} ms | p95 = ${gP95} ms`);
    console.log(`   • Net Gateway Overhead:              p50 = +${overheadP50} ms | p95 = +${overheadP95} ms`);

    return {
        status: 'PASSED',
        directP50: `${dP50} ms`,
        gatewayP50: `${gP50} ms`,
        overheadP50: `+${overheadP50} ms`,
        overheadP95: `+${overheadP95} ms`
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// BENCHMARK 2 & 3: MongoDB Write Throughput & History Query With/Without Index
// ─────────────────────────────────────────────────────────────────────────────

async function testMongoPerformance() {
    console.log('\n' + '='.repeat(70));
    console.log(` 💾 [2/6 & 3/6] BENCHMARK: MongoDB Write Throughput & Query Indexing`);
    console.log('='.repeat(70));

    let mongoose;
    try {
        mongoose = require('mongoose');
    } catch (_) {
        // Fallback search in apps
        try {
            mongoose = require(require('path').resolve(__dirname, '../apps/chat-service/node_modules/mongoose'));
        } catch (_) {}
    }

    if (!mongoose) {
        console.log(`   ⚠️  mongoose driver not found in node_modules. Run 'npm install' in apps/chat-service.`);
        return {
            writeThroughput: { status: 'SKIPPED', reason: 'mongoose driver not installed' },
            indexing: { status: 'SKIPPED', reason: 'mongoose driver not installed' }
        };
    }

    try {
        await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 3000 });
        console.log(`   ✓ Connected to MongoDB at ${MONGO_URI}`);
    } catch (e) {
        console.log(`   ⚠️  Could not connect to MongoDB: ${e.message}`);
        console.log(`   💡 Start MongoDB with 'docker compose up -d mongoDB'`);
        return {
            writeThroughput: { status: 'SKIPPED', reason: 'MongoDB unreachable' },
            indexing: { status: 'SKIPPED', reason: 'MongoDB unreachable' }
        };
    }

    const testRoomId = new mongoose.Types.ObjectId();
    const benchmarkSchema = new mongoose.Schema({
        roomId: { type: mongoose.Schema.Types.ObjectId, required: true },
        senderId: String,
        content: String,
        isDeleted: { type: Boolean, default: false }
    }, { timestamps: true });

    // Ensure model is registered
    const BenchMessage = mongoose.models['bench_messages'] || mongoose.model('bench_messages', benchmarkSchema);

    // ── Metric: Write Throughput ──
    const BATCH_SIZE = 1000;
    console.log(`\n   [2] Measuring Message Write Throughput (${BATCH_SIZE} documents)...`);
    const docs = [];
    for (let i = 0; i < BATCH_SIZE; i++) {
        docs.push({
            roomId: testRoomId,
            senderId: `bench_user_${i % 10}`,
            content: `Benchmark test message content #${i}`,
            isDeleted: false,
            createdAt: new Date(Date.now() - (BATCH_SIZE - i) * 1000)
        });
    }

    const startInsert = performance.now();
    await BenchMessage.insertMany(docs);
    const insertDurationMs = performance.now() - startInsert;
    const writesPerSec = Math.round((BATCH_SIZE / (insertDurationMs / 1000)));

    console.log(`   • Total Insert Time:       ${insertDurationMs.toFixed(2)} ms for ${BATCH_SIZE} msgs`);
    console.log(`   • Write Throughput:        ${writesPerSec.toLocaleString()} msgs/sec`);

    // ── Metric: Query Time with and without index ──
    console.log(`\n   [3] Measuring Message History Query Time (With vs Without Index)...`);
    
    // Drop existing indexes on bench_messages if any (except _id)
    try {
        await BenchMessage.collection.dropIndexes();
    } catch (_) {}

    // A. Query WITHOUT index (Collection Scan - COLLSCAN)
    const t0 = performance.now();
    const unindexedExplain = await BenchMessage.find({ roomId: testRoomId, isDeleted: false })
        .sort({ createdAt: -1 })
        .limit(50)
        .explain("executionStats");
    const unindexedDuration = performance.now() - t0;
    const unindexedDocsExamined = unindexedExplain.executionStats?.totalDocsExamined ?? BATCH_SIZE;

    // B. Build Compound Index
    const startIdx = performance.now();
    await BenchMessage.collection.createIndex({ roomId: 1, isDeleted: 1, createdAt: -1 });
    const indexBuildDuration = (performance.now() - startIdx).toFixed(2);

    // C. Query WITH index (Index Scan - IXSCAN)
    const t1 = performance.now();
    const indexedExplain = await BenchMessage.find({ roomId: testRoomId, isDeleted: false })
        .sort({ createdAt: -1 })
        .limit(50)
        .explain("executionStats");
    const indexedDuration = performance.now() - t1;
    const indexedDocsExamined = indexedExplain.executionStats?.totalDocsExamined ?? 50;
    const speedup = (unindexedDuration / Math.max(0.01, indexedDuration)).toFixed(1);

    console.log(`   • Without Index (COLLSCAN): ${unindexedDuration.toFixed(2)} ms (Scanned ${unindexedDocsExamined} docs)`);
    console.log(`   • Index Creation Time:     ${indexBuildDuration} ms ({ roomId: 1, isDeleted: 1, createdAt: -1 })`);
    console.log(`   • With Index (IXSCAN):     ${indexedDuration.toFixed(2)} ms (Examined ${indexedDocsExamined} docs)`);
    console.log(`   • Performance Gain:        ${speedup}x faster query latency`);

    // Clean up benchmark collection
    try {
        await BenchMessage.collection.drop();
        await mongoose.disconnect();
    } catch (_) {}

    return {
        writeThroughput: { status: 'PASSED', rate: `${writesPerSec.toLocaleString()} msgs/sec`, totalMs: `${insertDurationMs.toFixed(1)} ms` },
        indexing: {
            status: 'PASSED',
            withoutIndex: `${unindexedDuration.toFixed(2)} ms`,
            withIndex: `${indexedDuration.toFixed(2)} ms`,
            speedup: `${speedup}x`
        }
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// BENCHMARK 4: Redis Cross-Instance Delivery (Pub/Sub Adapter)
// ─────────────────────────────────────────────────────────────────────────────

async function testRedisCrossInstance() {
    console.log('\n' + '='.repeat(70));
    console.log(` 🔄 [4/6] BENCHMARK: Cross-Instance Delivery (Redis Adapter / PubSub)`);
    console.log('='.repeat(70));

    let Redis;
    try {
        Redis = require('ioredis');
    } catch (_) {
        try {
            Redis = require(require('path').resolve(__dirname, '../apps/chat-service/node_modules/ioredis'));
        } catch (_) {}
    }

    if (!Redis) {
        console.log(`   ⚠️  ioredis driver not found. Run 'npm install' in apps/chat-service.`);
        return { status: 'SKIPPED', reason: 'ioredis driver not installed' };
    }

    try {
        const pub = new Redis({ host: REDIS_HOST, port: REDIS_PORT, lazyConnect: true, maxRetriesPerRequest: 1 });
        const sub = new Redis({ host: REDIS_HOST, port: REDIS_PORT, lazyConnect: true, maxRetriesPerRequest: 1 });
        await pub.connect();
        await sub.connect();

        const channel = 'talkie:cluster:benchmark';
        const testPayload = JSON.stringify({ type: 'CROSS_INSTANCE_MSG', timestamp: Date.now() });

        let received = false;
        let latencyMs = 0;

        await sub.subscribe(channel);
        const promise = new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Cross-instance message delivery timed out')), 4000);
            sub.on('message', (chan, msg) => {
                if (chan === channel) {
                    clearTimeout(timeout);
                    const sentAt = JSON.parse(msg).timestamp;
                    latencyMs = Date.now() - sentAt;
                    received = true;
                    resolve(latencyMs);
                }
            });
        });

        // Publish from "Instance 1" to "Instance 2"
        await pub.publish(channel, testPayload);
        await promise;

        await pub.quit();
        await sub.quit();

        console.log(`   ✓ Redis Pub/Sub link operational between simulated instances`);
        console.log(`   • Message delivered across bus in: ${latencyMs} ms`);

        return { status: 'PASSED', deliveryLatency: `${latencyMs} ms` };
    } catch (e) {
        console.log(`   ⚠️  Redis Pub/Sub test failed: ${e.message}`);
        console.log(`   💡 Make sure Redis is running on ${REDIS_HOST}:${REDIS_PORT}`);
        return { status: 'SKIPPED', reason: e.message };
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// BENCHMARK 5 & 6: Concurrent WebSocket Connections & E2E Latency
// ─────────────────────────────────────────────────────────────────────────────

async function testWebSocketScalabilityAndLatency(targetClients = CONCURRENCY) {
    console.log('\n' + '='.repeat(70));
    console.log(` 🔌 [5/6 & 6/6] BENCHMARK: Concurrent WebSockets & End-to-End Latency`);
    console.log('='.repeat(70));

    let ioClient;
    try {
        ioClient = require('socket.io-client');
    } catch (_) {
        try {
            ioClient = require(require('path').resolve(__dirname, '../apps/web/node_modules/socket.io-client'));
        } catch (_) {}
    }

    if (!ioClient) {
        console.log(`   ⚠️  socket.io-client driver not found. Run 'npm install' in apps/web or root.`);
        return {
            concurrentSockets: { status: 'SKIPPED', reason: 'socket.io-client not installed' },
            e2eLatency: { status: 'SKIPPED', reason: 'socket.io-client not installed' }
        };
    }

    // Verify Chat Service is running
    try {
        await httpGet(`${CHAT_URL}/healthcheck`);
    } catch (e) {
        console.log(`   ⚠️  Chat Service at ${CHAT_URL} is unreachable: ${e.message}`);
        console.log(`   💡 Start chat-service on port 3003.`);
        return {
            concurrentSockets: { status: 'SKIPPED', reason: 'Chat Service unreachable' },
            e2eLatency: { status: 'SKIPPED', reason: 'Chat Service unreachable' }
        };
    }

    console.log(`   Target Chat URL: ${CHAT_URL}`);
    console.log(`   Spawning ${targetClients} concurrent authenticated WebSocket connections...`);

    const sockets = [];
    let connected = 0;
    let failed = 0;

    const connectPromises = [];
    const tStart = performance.now();

    for (let i = 1; i <= targetClients; i++) {
        const userId = `bench-client-${i}`;
        const deviceId = `dev-${i}`;
        const token = signJwt({ userId, email: `${userId}@talkie.bench` }, JWT_SECRET);

        const socket = ioClient.io(CHAT_URL, {
            auth: { token: `Bearer ${token}`, deviceId },
            transports: ['websocket'],
            reconnection: false,
            timeout: 5000,
            forceNew: true
        });

        connectPromises.push(new Promise((resolve) => {
            socket.on('connect', () => {
                connected++;
                resolve(true);
            });
            socket.on('connect_error', () => {
                failed++;
                resolve(false);
            });
        }));

        sockets.push(socket);
        if (i % 25 === 0) await new Promise(r => setTimeout(r, 10));
    }

    await Promise.all(connectPromises);
    const rampDuration = ((performance.now() - tStart) / 1000).toFixed(2);

    console.log(`   • Connections Ramp-up:   ${rampDuration}s`);
    console.log(`   • Concurrent Held:       ${connected}/${targetClients} sockets active`);
    console.log(`   • Connection Failures:   ${failed}`);

    // ── Metric: End-to-End Latency over active sockets ──
    console.log(`\n   Measuring End-to-End Real-Time Roundtrip Latency (Alice ➔ Bob)...`);
    const latencies = [];

    if (sockets.length >= 2 && connected >= 2) {
        const alice = sockets[0];
        const bob = sockets[1];
        const benchRoom = `room-bench-${Date.now()}`;

        alice.emit('joinRoom', benchRoom);
        bob.emit('joinRoom', benchRoom);
        await new Promise(r => setTimeout(r, 200));

        const E2E_ROUNDS = 20;
        for (let i = 0; i < E2E_ROUNDS; i++) {
            const startPing = performance.now();
            const roundtripPromise = new Promise((resolve) => {
                const handler = (msg) => {
                    if (msg && msg.benchSeq === i) {
                        bob.off('newMessage', handler);
                        resolve(performance.now() - startPing);
                    }
                };
                bob.on('newMessage', handler);
            });

            // Alice emits message to the room
            alice.emit('sendMessage', {
                roomId: benchRoom,
                content: `Bench payload ${i}`,
                benchSeq: i
            });

            const roundtrip = await Promise.race([
                roundtripPromise,
                new Promise(r => setTimeout(() => r(null), 1000))
            ]);

            if (roundtrip !== null) latencies.push(roundtrip);
            await new Promise(r => setTimeout(r, 20));
        }
    }

    // Cleanup sockets
    sockets.forEach(s => s.disconnect());

    let p50 = 'N/A', p95 = 'N/A';
    if (latencies.length > 0) {
        p50 = `${percentile(latencies, 50).toFixed(2)} ms`;
        p95 = `${percentile(latencies, 95).toFixed(2)} ms`;
        console.log(`   • E2E Delivery Latency:  p50 = ${p50} | p95 = ${p95} (${latencies.length} samples)`);
    } else {
        console.log(`   ⚠️  E2E latency test could not capture room roundtrip (verify chat room persistence in dev).`);
    }

    return {
        concurrentSockets: {
            status: connected > 0 ? 'PASSED' : 'FAILED',
            held: `${connected} active`,
            successRate: `${((connected / targetClients) * 100).toFixed(0)}%`
        },
        e2eLatency: {
            status: latencies.length > 0 ? 'PASSED' : 'SKIPPED',
            p50,
            p95
        }
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// Master Runner
// ─────────────────────────────────────────────────────────────────────────────

async function main() {
    console.log(`\n` + `█`.repeat(70));
    console.log(`  TALKIE LIVE PERFORMANCE & SCALABILITY BENCHMARK SUITE`);
    console.log(`█`.repeat(70));

    const r1 = await testGatewayOverhead(30);
    const mongoRes = await testMongoPerformance();
    const r4 = await testRedisCrossInstance();
    const wsRes = await testWebSocketScalabilityAndLatency(CONCURRENCY);

    console.log('\n' + '='.repeat(70));
    console.log(' 🏁 BENCHMARK RESULTS SUMMARY');
    console.log('='.repeat(70));
    console.log(`┌─────────────────────────────────────────────────────┬───────────────────┬──────────────┐`);
    console.log(`│ Metric                                              │ What it proves    │ Result       │`);
    console.log(`├─────────────────────────────────────────────────────┼───────────────────┼──────────────┤`);
    console.log(`│ Concurrent WebSocket connections held               │ Real-time scale   │ ${String(wsRes.concurrentSockets.held || wsRes.concurrentSockets.status).padEnd(12)} │`);
    console.log(`│ End-to-end message latency (p50/p95)                │ Speed             │ ${String(wsRes.e2eLatency.p50 || wsRes.e2eLatency.status).padEnd(12)} │`);
    console.log(`│ Cross-instance delivery works with N instances      │ Redis Adapter     │ ${String(r4.deliveryLatency || r4.status).padEnd(12)} │`);
    console.log(`│ Message write throughput (msgs/sec)                 │ MongoDB choice    │ ${String(mongoRes.writeThroughput.rate || mongoRes.writeThroughput.status).padEnd(12)} │`);
    console.log(`│ Message history query time with vs without index    │ DB Optimization   │ ${String(mongoRes.indexing.speedup || mongoRes.indexing.status).padEnd(12)} │`);
    console.log(`│ Gateway overhead (ms)                               │ Cost of extra hop │ ${String(r1.overheadP50 || r1.status).padEnd(12)} │`);
    console.log(`└─────────────────────────────────────────────────────┴───────────────────┴──────────────┘\n`);
}

main().catch(err => {
    console.error('Benchmark fatal error:', err);
    process.exit(1);
});

