/**
 * Enhanced Bun-native load test runner.
 *
 * Wraps the existing runLoadTest() from load-test-utils.ts and adds
 * authentication support, per-app config, and threshold checking.
 */
import { runLoadTest } from '@bitclaw/sqlite/load-test-utils';
import { createSessionPool } from '../auth/session';
/**
 * Run a full load test for an app using the Bun-native runner.
 *
 * 1. Tests public endpoints (no auth)
 * 2. Authenticates session pool (if auth configured)
 * 3. Tests authenticated endpoints with session cookies
 * 4. Merges results
 *
 * `options.signal` stops the run: no new phase starts, in-flight
 * requests are cancelled, and the promise rejects with `signal.reason`.
 */
export async function runAppLoadTest(config, mode, options = {}) {
    const modeConfig = config.modes[mode];
    const baseUrl = options.baseUrl ?? config.baseUrl;
    const { signal } = options;
    signal?.throwIfAborted();
    // Verify the app is reachable
    await verifyApp(baseUrl, config);
    const directUrl = config.directUrl;
    const allScenarios = [];
    let startedAt = new Date().toISOString();
    // 1. Public endpoints (CDN/main URL)
    if (config.publicEndpoints.length > 0) {
        const publicConfig = {
            baseUrl,
            endpoints: config.publicEndpoints,
            concurrencyLevels: [...modeConfig.concurrencyLevels],
            durationSec: modeConfig.durationSec,
            warmupRequests: modeConfig.warmupRequests,
            repeat: modeConfig.repeat,
            signal
        };
        const publicResults = await runLoadTest(publicConfig);
        startedAt = publicResults.startedAt;
        if (directUrl) {
            for (const s of publicResults.scenarios) {
                s.via = 'cdn';
                s.label = `${s.label} (CDN)`;
            }
        }
        allScenarios.push(...publicResults.scenarios);
    }
    // 2. Direct origin pass - run public endpoints against directUrl and interleave
    if (directUrl && config.publicEndpoints.length > 0) {
        signal?.throwIfAborted();
        await verifyApp(directUrl, config);
        const directConfig = {
            baseUrl: directUrl,
            endpoints: config.publicEndpoints,
            concurrencyLevels: [...modeConfig.concurrencyLevels],
            durationSec: modeConfig.durationSec,
            warmupRequests: modeConfig.warmupRequests,
            repeat: modeConfig.repeat,
            signal
        };
        const directResults = await runLoadTest(directConfig);
        for (const s of directResults.scenarios) {
            s.via = 'direct';
            s.label = `${s.label} (Direct)`;
        }
        // Interleave CDN and Direct: CDN@50, Direct@50, CDN@100, Direct@100...
        const cdnScenarios = allScenarios.splice(0);
        const directScenarios = directResults.scenarios;
        for (let i = 0; i < cdnScenarios.length; i++) {
            allScenarios.push(cdnScenarios[i]);
            if (i < directScenarios.length) {
                allScenarios.push(directScenarios[i]);
            }
        }
        if (directScenarios.length > cdnScenarios.length) {
            allScenarios.push(...directScenarios.slice(cdnScenarios.length));
        }
    }
    // 2. Authenticated endpoints
    // Supplied session cookies are credentials enough: requiring a password
    // too skipped every authenticated endpoint of a cookie-based run, which
    // then passed its thresholds with zero requests.
    const hasSessionCookies = (config.sessionCookies?.length ?? 0) > 0;
    if (!options.publicOnly &&
        (config.auth || hasSessionCookies) &&
        config.authenticatedEndpoints.length > 0) {
        const email = config.auth
            ? (config.auth.credentials?.email ?? process.env[config.auth.emailEnvVar])
            : undefined;
        const password = config.auth
            ? (config.auth.credentials?.password ??
                process.env[config.auth.passwordEnvVar])
            : undefined;
        if (!hasSessionCookies && (!email || !password)) {
            console.warn(`Skipping ${config.authenticatedEndpoints.length} authenticated endpoint(s) - no credentials provided. ` +
                `Set ${config.auth?.emailEnvVar} and ${config.auth?.passwordEnvVar}, or pass sessionCookies, to include them.`);
        }
        else {
            let authedEndpoints;
            if (hasSessionCookies && config.sessionCookies) {
                // Per-worker distribution: each concurrent worker gets a distinct cookie.
                // cookiePool is threaded through EndpointConfig down to runScenario,
                // where worker i picks cookiePool[i % cookiePool.length].
                //
                // When sessionParams is also set, each endpoint's `path` is treated
                // as a `{token}` template and resolved per-session into a parallel
                // pathPool - worker i then requests pathPool[i % pathPool.length],
                // the same index that picks its cookie, so a session's cookie and
                // its own URL always travel together.
                authedEndpoints = config.authenticatedEndpoints.map(ep => {
                    const pathPool = config.sessionParams?.map(params => ep.path.replace(/\{(\w+)\}/g, (match, token) => Object.hasOwn(params, token) ? params[token] : match));
                    return {
                        ...ep,
                        failOnRedirect: ep.failOnRedirect ?? true,
                        cookiePool: config.sessionCookies,
                        ...(pathPool ? { pathPool } : {})
                    };
                });
            }
            else {
                // Existing path: authenticate a small pool via OTP, assign per endpoint.
                const maxConcurrency = Math.max(...modeConfig.concurrencyLevels);
                const poolSize = Math.max(1, Math.ceil(maxConcurrency / 20));
                signal?.throwIfAborted();
                if (!config.auth)
                    throw new Error('unreachable: no auth and no session cookies');
                const sessions = await createSessionPool(baseUrl, config.auth, poolSize);
                authedEndpoints = config.authenticatedEndpoints.map((ep, i) => ({
                    ...ep,
                    // An authenticated page that redirects refused the session.
                    failOnRedirect: ep.failOnRedirect ?? true,
                    headers: {
                        ...ep.headers,
                        Cookie: sessions[i % sessions.length].cookies
                    }
                }));
            }
            const authedConfig = {
                baseUrl,
                endpoints: authedEndpoints,
                concurrencyLevels: [...modeConfig.concurrencyLevels],
                durationSec: modeConfig.durationSec,
                warmupRequests: modeConfig.warmupRequests,
                repeat: modeConfig.repeat,
                signal
            };
            const authedResults = await runLoadTest(authedConfig);
            allScenarios.push(...authedResults.scenarios);
        }
    }
    else if (!options.publicOnly &&
        config.authenticatedEndpoints.length > 0 &&
        !config.auth) {
        console.warn(`Skipping ${config.authenticatedEndpoints.length} authenticated endpoint(s) - no auth config provided`);
    }
    signal?.throwIfAborted();
    return {
        baseUrl,
        startedAt,
        completedAt: new Date().toISOString(),
        scenarios: allScenarios
    };
}
async function verifyApp(baseUrl, config) {
    const checkPath = config.publicEndpoints[0]?.path ??
        config.authenticatedEndpoints[0]?.path ??
        '/';
    try {
        const response = await fetch(`${baseUrl}${checkPath}`, {
            signal: AbortSignal.timeout(5000),
            redirect: 'manual'
        });
        if (response.status >= 500) {
            throw new Error(`App returned ${response.status} at ${baseUrl}${checkPath}`);
        }
    }
    catch (error) {
        if (error instanceof Error && error.message.includes('App returned')) {
            throw error;
        }
        throw new Error(`Cannot reach ${baseUrl}\n` +
            `Make sure ${config.appName} is running (e.g., bun run dev)`);
    }
}
