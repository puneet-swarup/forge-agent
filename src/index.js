#!/usr/bin/env node
// src/index.js — CLI entry point for Forge Agent
'use strict';

const path         = require('path');
const fs           = require('fs');

// Handle EPIPE errors (e.g. when piping to 'head')
process.stdout.on('error', err => { if (err.code === 'EPIPE') process.exit(0); });
process.stderr.on('error', err => { if (err.code === 'EPIPE') process.exit(0); });

// ─────────────────────────────────────────────
//  Instance isolation — must run BEFORE config.js is required.
//  config.js reads process.env.FORGE_SESSION_DIR at module load.
// ─────────────────────────────────────────────
(function parseInstanceArgs() {
  const argv = process.argv.slice(2);

  const getVal = (names) => {
    for (const n of names) {
      for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === n && argv[i + 1] && !argv[i + 1].startsWith('-')) {
          return argv[i + 1];
        }
        if (a.startsWith(n + '=')) {
          return a.slice(n.length + 1);
        }
      }
    }
    return null;
  };

  const explicitDir = getVal(['--session-dir']);
  const sessionName = getVal(['--session', '-s']);
  const roleName    = getVal(['--role']);

  const registry = require('./session-registry');
  const wantsAuto = sessionName === 'auto'
    || argv.includes('--new-session')
    || argv.includes('--random-session');

  if (explicitDir) {
    process.env.FORGE_SESSION_DIR  = path.resolve(explicitDir);
    process.env.FORGE_SESSION_NAME = path.basename(process.env.FORGE_SESSION_DIR);
  } else if (wantsAuto) {
    const generated = registry.generateSessionName();
    process.env.FORGE_SESSION_NAME = generated;
    process.env.FORGE_SESSION_DIR  = registry.sessionDirFor(generated);
  } else if (sessionName) {
    try {
      process.env.FORGE_SESSION_DIR  = registry.sessionDirFor(sessionName);
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
    process.env.FORGE_SESSION_NAME = sessionName;
  }

  if (roleName) {
    process.env.FORGE_ROLE = roleName;
  } else if (process.env.FORGE_SESSION_NAME) {
    process.env.FORGE_ROLE = process.env.FORGE_SESSION_NAME;
  }

  // Write a 'starting' heartbeat IMMEDIATELY (before browser launch) so `ps`
  // can see an agent that is still booting or blocked at login. A short-lived
  // command (--help, --version, --ps, --doctor, ...) is not an instance: it
  // must not register itself, or `--ps` lists itself as running.
  const EPHEMERAL_FLAGS = [
    '--help', '-h', '--version', '-v', '--ps', 'ps', '--doctor', '--diagnose',
    '--config-path', '--setup', '--calibrate', '--examples', '--list-examples',
    '--show-template', '--snapshots', '--completions', '--manpage', '--round-trip',
  ];
  const ephemeral = EPHEMERAL_FLAGS.some((f) => process.argv.includes(f));
  if (!ephemeral) {
    try { registry.writeHeartbeat({ status: 'starting', startedAt: Date.now() }); } catch (_) {}
  }
})();

const config       = require('./config');
const logger       = require('./logger');
const { Errors, displayError } = require('./errors');


// ─────────────────────────────────────────────
//  Unified config application
// ─────────────────────────────────────────────

// ─────────────────────────────────────────────
//  Parse CLI arguments
// ─────────────────────────────────────────────

/**
 * Every flag the CLI understands.
 *
 * Kept next to the parser so an unknown flag can be reported instead of
 * absorbed — the failure mode that let `--model=gemini` silently do nothing for
 * as long as it did. `tests/cli-flags.test.js` asserts this list stays in step
 * with the help text.
 */
const KNOWN_FLAGS = new Set([
  // Handled before parseArgs (they set the session directory before config loads)
  '--session', '-s', '--session-dir', '--role', '--random-session',
  // Boolean and value flags in the switch
  '--ask', '--chat', '--test-model', '-i', '--interactive', '--debug', '--verbose', '--security',
  '--audit-log', '--strict-sandbox', '--sponsor', '--no-sponsor-nudge',
  '--launch-assets', '--headless', '--instances', '--ps', 'ps', '--new-session',
  '--dashboard', '--headed', '--diagnose', '--round-trip', '--no-loom',
  '--model', '--model-url', '--api-key', '--profile', '--custom-profile',
  '--new-plugin', '--template', '--save-template', '--remove-template',
  '--show-template', '--examples', '--list-examples', '--timeout',
  '--tool-timeout', '--max-parallel', '--max-iterations', '--max-runtime',
  '--max-tool-calls', '--rollback', '--snapshots', '--list-plugins',
  '--list-profiles', '--history', '--history-search', '--resume', '--rerun',
  '--help', '--watch-pattern', '--watch-debounce', '--watch-max',
  '--watch-cooldown', '--task', '--summary', '--config-path', '--doctor',
  '--setup', '--cheatsheet', '--completion-bash', '--completion-zsh',
  '--completion-fish', '--port', '--format', '--output', '--no-tui',
  '--no-memory', '--no-cache', '--no-timeout', '--no-prompt-pause',
  '--clear-memory', '--save-log', '--calibrate', '--plan', '--think',
  '--json', '--local-model', '--local-port', '--version', '-v', '--help',
  '--world', '--unrestricted',
  // Documented in --help; the test asserts this list cannot fall behind it.
  '--dir', '--history-stats', '--resume-work', '--parallel', '--list-templates',
  '--template-search', '--timestamp', '--compact', '--watch', '--benchmark',
  '--benchmark-compare', '--benchmark-json', '--benchmark-iterations',
  '--benchmark-save', '--continue', '--no-interactive', '--history-clear',
  '--config', '--prompt-pause', '--audio-sync', '--audio-async',
  '--parallel-tools', '--no-parallel-tools', '--completion-install',
  '--diagnostics', '--man', '--man-install',
  '--auto', '--copy', '--ollama-url', '--ollama-api-key', '--probe',
  '--pause', '--no-pause', '--with-ui',
]);

/**
 * The closest known flag to a typo, for a "did you mean" hint.
 *
 * Deliberately simple: same first three characters, or within two edits. A
 * wrong suggestion is noise; no suggestion is a missed hint.
 *
 * @param {string[]} flags
 * @returns {string[]}
 */
function closestFlags(flags) {
  const out = [];

  for (const flag of flags) {
    let best = null;
    let bestScore = Infinity;

    for (const known of KNOWN_FLAGS) {
      if (!known.startsWith('--')) continue;

      const a = flag.slice(2);
      const b = known.slice(2);
      if (a === b) continue;

      // Same first letter, or it is not a plausible typo of this flag —
      // "--modle" is a transposition of "--model", not of "--role".
      if (!a || !b || a[0] !== b[0]) continue;

      // Cheap edit distance, bounded: enough to catch a transposition.
      const distance = levenshtein(a, b);
      if (distance < bestScore && distance <= 2) {
        bestScore = distance;
        best = known;
      }
    }

    if (best) out.push(best);
  }

  return [...new Set(out)];
}

/** Bounded Levenshtein distance between two short strings. */
function levenshtein(a, b) {
  if (Math.abs(a.length - b.length) > 3) return Infinity;

  const rows = [];
  for (let i = 0; i <= a.length; i++) rows.push([i]);
  for (let j = 0; j <= b.length; j++) rows[0][j] = j;

  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      rows[i][j] = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + cost
      );
    }
  }

  return rows[a.length][b.length];
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = {
    _unknown    : [],   // flags we did not recognise; reported, never silent
    task        : null,
    ask         : false,
    askPrompt   : null,
    chat        : false,
    interactive : false,
    debug       : false,
    headless    : false,
    saveLog     : false,
    workingDir  : null,
    calibrate   : false,
    plan        : false,
    think       : false,
    noTui       : false,
    compact     : false,
    noMemory    : false,
    noCache     : false,
    noTimeout   : false,
    noPromptPause: false,
    clearMemory : false,
    listPlugins : false,
    listProfiles: false,
    history     : null,
    historyStats: false,
    historyClear: false,
    historySearch: null,
    resume      : null,
    rerun       : null,
    noInteractive: false,
    setup       : false,
    configPath  : false,
    watch       : false,
    watchPatterns: [],
    watchDebounce: null,
    watchMax    : null,
    watchCooldown: null,
    template    : null,
    vars        : null,
    listTemplates: false,
    templateSearch: null,
    saveTemplate: null,
    removeTemplate: null,
    showTemplate: null,
    examples: null,
    listExamples: null,
    completionBash: false,
    completionZsh: false,
    completionFish: false,
    completionInstall: false,
    format      : 'text',
    outputFile  : null,
    timestamp   : false,
    timeout: null,
    toolTimeout: null,
    cheatsheet  : false,
    man         : false,
    manInstall  : false,
    version     : false,
    help        : null,
    benchmark   : null,
    benchmarkCompare: false,
    benchmarkSave: null,
    benchmarkJson: false,
    benchmarkIterations: 3,
    diagnostics : false,
    doctor      : false,
    summary     : false,
    copy        : false,
    security    : false,
    auditLog    : false,
    strictSandbox: false,
    verbose     : false,
    sponsor     : false,
    noSponsorNudge: false,
    launchAssets: null,
    testModel: null,
	session     : null,
    sessionDir  : null,
    role        : null,
    parallelTools: null,
    maxParallel: null,
    audioSync: null,
    audioAsync: null,
    listInstances: null,
    newSession: null,
    json: null,
    auto: null,
    resumeWork: null,
    parallel: null,
    modelUrl: null,
    apiKey: null,
    localModel: null,
    localPort: null,
    };

    let i = 0;
    while (i < args.length) {
    const a = args[i];
    switch (a) {
      case '--test-model':  opts.testModel   = true;    break;
      case '-i':
      case '--interactive': opts.interactive = true;    break;
      case '--ask':         opts.ask         = true;    break;
      case '--chat':        opts.chat        = true;    break;
      case '--debug':       opts.debug       = true;    break;
      case '--verbose':     opts.verbose     = true;    break;
      case '--security':    opts.security    = true;    break;
      case '--audit-log':   opts.auditLog    = true;    break;
      case '--strict-sandbox': opts.strictSandbox = true; break;
      case '--sponsor':     opts.sponsor     = true;    break;
      case '--no-sponsor-nudge': opts.noSponsorNudge = true; break;
      case '--launch-assets': opts.launchAssets = true; break;
      case '--headless':    opts.headless    = true;    break;
      case '--instances':
      case '--ps':
      case 'ps':            opts.listInstances = true; break;
      case '--new-session': opts.newSession = true;   break;
      case '--dashboard':   opts.dashboard   = true;    break;
      case '--headed':      opts.headed      = true;    break;
      case '--diagnose':    opts.diagnose    = true;    break;
      case '--round-trip':  opts.roundTrip   = true;    break;
      case '--no-loom':     opts.noLoom      = true;    break;
      case '--probe':       opts.probe       = true;    break;
      case '--no-pause':    opts.noPause     = true;    break;
      case '--with-ui':     opts.withUi      = true;    break;
      case '--port':        opts.port        = args[++i]; break;
      case '--json':        opts.json = true;         break;
      case '-a':
      case '--auto':        opts.auto = true;         break;
      case '--parallel':    opts.parallel = true;     break;
      case '--resume-work':
      case '--continue':    opts.resumeWork = true;   break;
      case '--audio-sync':   opts.audioSync = true;   break;
      case '--audio-async':  opts.audioAsync = true;  break;
      case '--parallel-tools':   opts.parallelTools = true;  break;
      case '--no-parallel-tools': opts.parallelTools = false; break;
      case '--save-log':    opts.saveLog     = true;    break;
      case '--calibrate':   opts.calibrate   = true;    break;
      case '--plan':        opts.plan        = true;    break;
      case '--think':       opts.think       = true;    break;
      case '--no-tui':      opts.noTui       = true;    break;
      case '--compact':     opts.compact     = true;    break;
      case '--no-memory':   opts.noMemory    = true;    break;
      case '--no-cache':    opts.noCache     = true;    break;
      case '--no-timeout':  opts.noTimeout   = true;    break;
      case '--no-prompt-pause': opts.noPromptPause = true; break;
      case '--prompt-pause':    opts.promptPause   = true; break;
      case '--clear-memory': opts.clearMemory = true;   break;
      case '--max-iterations': opts.maxIterations = args[++i]; break;
      case '--max-runtime':    opts.maxRuntime    = args[++i]; break;
      case '--max-tool-calls': opts.maxToolCalls  = args[++i]; break;
      case '--rollback':    opts.rollback    = args[++i]; break;
      case '--snapshots':   opts.snapshots   = true;    break;
      case '--list-plugins': opts.listPlugins = true;   break;
      case '--list-profiles': opts.listProfiles = true; break;
      case '--history':     opts.history     = 20;     break;
      case '--history-stats': opts.historyStats = true; break;
      case '--history-clear': opts.historyClear = true; break;
      case '--no-interactive': opts.noInteractive = true; break;
      case '--resume':      opts.resume      = true;    break;
      case '--rerun':       opts.rerun       = true;    break;
      case '--cheatsheet':  opts.cheatsheet  = true;    break;
      case '--man':         opts.man         = true;    break;
      case '--man-install': opts.manInstall  = true;    break;
      case '--setup':
      case '--config':      opts.setup       = true;    break;
      case '--config-path': opts.configPath  = true;    break;
      case '--watch':       opts.watch       = true;    break;
      case '--timestamp':   opts.timestamp   = true;    break;
      case '--list-templates': opts.listTemplates = true; break;
      case '--profile':     opts.profile     = args[++i]; break;
      case '--custom-profile': opts.customProfile = args[++i]; break;
      case '--new-plugin':  opts.newPlugin    = args[++i]; break;
      case '--template':    opts.template    = args[++i]; break;
      case '--save-template': opts.saveTemplate = args[++i]; break;
      case '--remove-template': opts.removeTemplate = args[++i]; break;
      case '--show-template': opts.showTemplate = args[++i]; break;
      case '--examples':    opts.examples    = true;    break;
      case '--list-examples': opts.listExamples = true; break;
      case '--benchmark':   opts.benchmark   = true;    break;
      case '--benchmark-compare': opts.benchmarkCompare = true; break;
      case '--benchmark-json': opts.benchmarkJson = true; break;
      case '--diagnostics': opts.diagnostics = true;    break;
      case '--doctor':      opts.doctor      = true;    break;
      case '--summary':     opts.summary     = (args[i + 1] && !args[i + 1].startsWith('-')) ? args[++i] : true; break;
      case '--copy':        opts.copy        = true;    break;
      case '--timeout':     opts.timeout     = args[++i]; break;
      case '--tool-timeout': opts.toolTimeout = args[++i]; break;
      case '--max-parallel': opts.maxParallel = args[++i]; break;
      case '-v':
      case '--version':     opts.version     = true;    break;
      case '-h':
      case '--help':        opts.help        = true;    break;
      case '--completion-bash': opts.completionBash = true; break;
      case '--completion-zsh':  opts.completionZsh = true; break;
      case '--completion-fish': opts.completionFish = true; break;
      case '--completion-install': opts.completionInstall = true; break;
      case '-m':
      case '--model':
        opts.model = args[++i];
        break;

      case '-s':
      case '--session':
        opts.session = args[++i];
        break;

      case '--session-dir':
        opts.sessionDir = args[++i];
        break;

      case '--role':
        opts.role = args[++i];
        break;

      case '--model-url':
      case '--ollama-url':
        opts.modelUrl = args[++i];
        break;

      case '--api-key':
      case '--ollama-api-key':
        opts.apiKey = args[++i];
        break;

      case '--local-model':
        opts.localModel = args[++i];
        break;

      case '--local-port':
        opts.localPort = args[++i];
        break;

      case '-d':
      case '--dir':
        opts.workingDir = args[++i];
        break;

      case '-t':
      case '--task':
        opts.task = args[++i];
        break;

      default:
        if (a && a.startsWith('--history=')) {
          opts.history = parseInt(a.split('=')[1]);
        } else if (a && a.startsWith('--history-search=')) {
          opts.historySearch = a.split('=')[1];
        } else if (a && a.startsWith('--resume=')) {
          opts.resume = a.split('=')[1];
        } else if (a && a.startsWith('--rerun=')) {
          opts.rerun = a.split('=')[1];
        } else if (a && a.startsWith('--model=')) {
          // `--model=gemini` was never parsed: only the two-token form worked.
          // Every documented example uses `=`, so the flag was silently ignored
          // and the run used whatever config held.
          opts.model = a.split('=')[1];
        } else if (a && a.startsWith('--diagnose=')) {
          opts.diagnose = a.split('=')[1];
        } else if (a && a.startsWith('--pause=')) {
          // --pause=15        -> 15s before each prompt, for the selected model
          // --pause=deepseek:15  -> 15s for deepseek, whichever model is selected
          const value = a.slice('--pause='.length);
          const colon = value.lastIndexOf(':');

          if (colon > 0) {
            const model = value.slice(0, colon).toLowerCase();
            const seconds = Number(value.slice(colon + 1));
            opts.pauseByModel = { ...(opts.pauseByModel || {}), [model]: seconds };
          } else {
            opts.pauseSeconds = Number(value);
          }
        } else if (a && a.startsWith('--with-ui=')) {
          opts.withUi = a.split('=')[1];
        } else if (a && a.startsWith('--probe=')) {
          opts.probe = a.split('=')[1];
        } else if (a && a.startsWith('--port=')) {
          opts.port = a.split('=')[1];
        } else if (a && a.startsWith('--help=')) {
          opts.help = a.split('=')[1];
        } else if (a && a.startsWith('--watch-pattern=')) {
          opts.watchPatterns.push(a.split('=')[1]);
        } else if (a && a.startsWith('--watch-debounce=')) {
          opts.watchDebounce = parseInt(a.split('=')[1]);
        } else if (a && a.startsWith('--watch-max=')) {
          opts.watchMax = parseInt(a.split('=')[1]);
        } else if (a && a.startsWith('--watch-cooldown=')) {
          opts.watchCooldown = parseInt(a.split('=')[1]);
        } else if (a && a.startsWith('--template=')) {
          opts.template = a.split('=')[1];
        } else if (a && a.startsWith('--template-search=')) {
          opts.templateSearch = a.split('=')[1];
        } else if (a && a.startsWith('--examples=')) {
          opts.examples = a.split('=')[1];
        } else if (a && a.startsWith('--list-examples=')) {
          opts.listExamples = a.split('=')[1];
        } else if (a && a.startsWith('--benchmark=')) {
          opts.benchmark = a.split('=')[1];
        } else if (a && a.startsWith('--benchmark-save=')) {
          opts.benchmarkSave = a.split('=')[1];
        } else if (a && a.startsWith('--benchmark-iterations=')) {
          opts.benchmarkIterations = parseInt(a.split('=')[1]);
        } else if (a && a.startsWith('--vars=')) {
          opts.vars = a.split('=')[1];
        } else if (a && a.startsWith('--format=')) {
          opts.format = a.split('=')[1];
        } else if (a && a.startsWith('--output=')) {
          opts.outputFile = a.split('=')[1];
        } else if (a && a.startsWith('--session=')) {
          opts.session = a.split('=')[1];
        } else if (a && a.startsWith('--session-dir=')) {
          opts.sessionDir = a.split('=')[1];
        } else if (a && a.startsWith('--role=')) {
          opts.role = a.split('=')[1];
        } else if (a && a.startsWith('--model-url=')) {
          opts.modelUrl = a.slice('--model-url='.length);
        } else if (a && a.startsWith('--ollama-url=')) {
          opts.modelUrl = a.slice('--ollama-url='.length);
        } else if (a && a.startsWith('--api-key=')) {
          opts.apiKey = a.slice('--api-key='.length);
        } else if (a && a.startsWith('--ollama-api-key=')) {
          opts.apiKey = a.slice('--ollama-api-key='.length);
        } else if (a && a.startsWith('--local-model=')) {
          opts.localModel = a.slice('--local-model='.length);
        } else if (a && a.startsWith('--local-port=')) {
          opts.localPort = a.slice('--local-port='.length);
        } else if (a && a.startsWith('--max-parallel=')) {
          opts.maxParallel = a.split('=')[1];
        } else if (a && a.startsWith('--test-model=')) {
          opts.testModel = a.split('=')[1];
        } else if (a && a.startsWith('--') && a.includes('=') && !a.startsWith('--no-')) {
          // Every documented `--flag=<value>` should work, not only the handful
          // with a bespoke branch. Unknown --flag=value pairs are ignored rather
          // than becoming the task text.
          const [flag, ...rest] = a.split('=');
          const value = rest.join('=');
          const EQUALS_FLAGS = {
            '--save-template': 'saveTemplate',
            '--show-template': 'showTemplate',
            '--timeout': 'timeout',
            '--task': 'task',
            '--tool-timeout': 'toolTimeout',
            '--max-iterations': 'maxIterations',
            '--max-runtime': 'maxRuntime',
            '--max-tool-calls': 'maxToolCalls',
            '--rollback': 'rollback',
            '--custom-profile': 'customProfile',
            '--launch-assets': 'launchAssets',
            '--max-parallel': 'maxParallel',
            '--template': 'template',
            '--remove-template': 'removeTemplate',
            '--new-plugin': 'newPlugin',
            '--session': 'session',
            '--ask': 'askPrompt',
            '--model-url': 'modelUrl',
            '--api-key': 'apiKey',
          };
          if (EQUALS_FLAGS[flag]) {
            opts[EQUALS_FLAGS[flag]] = value;
          } else if (!KNOWN_FLAGS.has(flag)) {
            // An unrecognised --flag=value: record it rather than absorbing it.
            opts._unknown.push(flag);
          }
        } else if (a && a.startsWith('-') && !a.startsWith('--') && a.length > 2
                   && !a.startsWith('-v')) {
          // A short flag we do not know (a typo like -x).
          opts._unknown.push(a);
        } else if (a && a.startsWith('--')) {
          // A long flag we do not know. Silently ignoring these is how
          // `--model=gemini` looked like it worked while the run used whatever
          // the config held; a typo should be visible, not absorbed.
          opts._unknown.push(a.split('=')[0]);
        } else if (a && !a.startsWith('-')) {
          // Accumulate only the non-flag words. `forge-agent "do the thing"
          // --model=gemini` used to set the task to "do the thing
          // --model=gemini" and never parse the flag.
          opts.task = opts.task ? `${opts.task} ${a}` : a;
        }
    }
    i++;
  }

  return opts;
}

// ─────────────────────────────────────────────
//  Help text
// ─────────────────────────────────────────────

function printHelp() {
  const isTTY = process.stdout.isTTY;
  const c = (code, text) => isTTY ? `\x1b[${code}m${text}\x1b[0m` : text;
  const version = require('../package.json').version;
  
  console.log(`
${c('1;36', '╔═════════════════════════════════════════════════════════════════════╗')}
${c('1;36', '║')}  ${c('1;37', '🔨  Forge Agent v' + version + ' — Autonomous AI Coding')}                      ${c('1;36', '║')}
${c('1;36', '║')}  ${c('0;90', 'No API key needed. Drives DeepSeek, Gemini, Qwen, ChatGPT and Google.')}                   ${c('1;36', '║')}
${c('1;36', '╚═════════════════════════════════════════════════════════════════════╝')}

${c('1;36', 'USAGE')}
  forge-agent [OPTIONS] [TASK]
  fa          [OPTIONS] [TASK]

${c('1;36', 'QUICK START')}
  forge-agent "build a REST API with Express"        ${c('0;90', '# single task')}
  forge-agent --interactive                           ${c('0;90', '# multiple tasks')}
  forge-agent --profile=backend "refactor auth"      ${c('0;90', '# use a profile')}
  forge-agent --template=add-typescript              ${c('0;90', '# use a template')}
  forge-agent --resume                               ${c('0;90', '# resume last session')}

${c('1;36', 'CORE OPTIONS')}
  -i, --interactive      Multiple tasks with shared AI context
      --dir <path>       Set working directory (default: current dir)
      --model <name>     AI model: deepseek (default) | gemini | qwen | chatgpt | google
                           | local | ollama | colab
      --model-url <url>  Colab/Ollama endpoint for --model=colab|local (alias: --ollama-url)
      --model=sarvam     Sarvam AI's API (needs SARVAM_API_KEY, no browser)
      --api-key <key>    Bearer token for that endpoint (alias: --ollama-api-key)
      --local-model <n>  Model name passed to the endpoint
      --local-port <n>   Local proxy port (default: 1337)
      --profile <name>   Profile: default | backend | frontend |
                         data-science | devops
      --ask "<prompt>"   One prompt in, one reply out — no tools, no files,
                         stdout carries the reply only (docs/ASK_MODE.md)
      --chat             Long-lived chat: JSON lines in on stdin, JSON lines out
                         on stdout, one conversation kept across turns
                         (docs/CHAT_MODE.md)
      --plan             Show execution plan before acting
      --think            Display R1 reasoning (DeepSeek only)

${c('1;36', 'MEMORY & SESSIONS')}
      --resume           Resume a previous task (interactive picker)
      --resume=last      Resume most recent task immediately
      --resume=<id>      Resume specific task by history id
      --rerun            Re-run most recent task fresh
      --history          Browse past tasks
      --history=<N>      Show last N history entries
      --history-stats    Show usage statistics
      --history-search=<term>  Search past tasks
      --session <name>   Named session (own browser profile, own login).
                         Enables running multiple agents side-by-side.
      --session auto     Auto-generate a unique human-readable session name
                         (e.g. brave-otter-9f3a) with its own profile.
      --new-session      Alias for --session auto.
      ps, --ps, --instances  List all running instances (use --json for JSON).
      --dashboard        Local web view of agents, sessions, projects and tasks
      --port=<n>         Dashboard port (default 7777)
      --session-dir <p>  Explicit session directory (advanced).
      --role <name>      Role label. Defaults to session name.
  -a, --auto             Run open FORGE_TODO.md items unattended (no prompt).
      --resume-work      Auto-resume pending FORGE_TODO.md / SESSION_CONTEXT.md.
      --parallel         Run open TODO items across parallel child agents.
                         Cap concurrency with --max-parallel=<n> (default 3).
      --no-memory        Skip memory for this run

${c('1;36', 'TEMPLATES & EXAMPLES')}
      --template=<name>  Run a saved task template
      --list-templates   List all available templates
      --examples         Show interactive example gallery
      --examples=<id>    Run specific example project
      --list-examples    List all example projects
      --save-template=<name>  Save current task as template
      --show-template=<name>  Show full template details
      --template-search=<q>   Search templates

${c('1;36', 'OUTPUT & FORMAT')}
      --format=<name>    Output format: text | markdown | json |
                         json-raw | minimal | silent
      --output=<file>    Write output to file
      --timestamp        Add timestamp to json output
      --no-tui           Plain text output (no enhanced UI)
      --compact          Compact output (less detail per step)

${c('1;36', 'WATCH MODE')}
      --watch            Watch files and re-run on changes
      --watch-pattern=<glob>   Files to watch (e.g. "src/**/*.js")
      --watch-debounce=<ms>    Delay before running (default: 1000)
      --watch-max=<N>    Max runs before stopping
      --watch-cooldown=<ms>    Min time between runs (default: 5000)

${c('1;36', 'BENCHMARKING')}
      --benchmark        Run all performance benchmarks
      --benchmark=<cat>  Run one category (parser|tools|search|truncation|memory)
      --benchmark-compare Compare current vs previous results
      --benchmark-json   Output results as JSON
      --benchmark-iterations=<N> Number of runs per benchmark (default: 3)
      --benchmark-save=<tag> Save report with custom name tag

${c('1;36', 'PERFORMANCE')} (for slow machines / slow internet)
      --timeout=<secs>        Response timeout in seconds (default: 600)
      --no-timeout            Wait forever for AI responses
      --task=<task>, -t <task>  Provide the task as a flag instead of positionally
      --continue              Continue pending work from the last session
      --no-cache              Disable the in-session tool result cache
      --no-interactive        Never prompt; auto-continue (CI / scripts)
      --verbose               Extra diagnostic output
      --tool-timeout=<secs>   Shell command timeout (default: 300)

${c('1;36', 'RUN BUDGET')} (enforced by src/budget.js)
      --max-iterations=<n>    Loop iterations for this run (default: 100)
      --max-runtime=<dur>     Wall clock: 90, 30s, 90m, 2h (default: off)
      --max-tool-calls=<n>    Executed tool calls for this run (default: off)

${c('1;36', 'RECOVERY')} (snapshots of files this agent changed)
      --snapshots             List files that can be restored
      --rollback=<path>       Restore a file to its pre-session state

${c('1;36', 'HISTORY & HOUSEKEEPING')}
      --history-clear         Delete saved task history
      --clear-memory          Forget project memory for this working directory
      --remove-template <n>   Delete a saved task template

${c('1;36', 'PLUGINS & PROFILES')}
      --list-plugins     List all loaded custom plugins
      --new-plugin <n>   Create a plugin stub file
      --list-profiles    List all available profiles
      --custom-profile=<file>  Load profile from JSON file

${c('1;36', 'CONFIGURATION')}
      --setup            Run the interactive setup wizard
      --config           Alias for --setup
      --config-path      Show path to active config file

${c('1;36', 'SECURITY')}
      --security              Show the current security posture
      --strict-sandbox        Restrict all file access to the working directory
      --audit-log             Append every tool call to ~/.forge-agent/audit.log

${c('1;36', 'DEBUGGING')}
      --debug            Verbose output with raw AI responses
      --headless         Run browser invisibly (no window)
      --prompt-pause     Restore the fixed 10-20s pause before each prompt
      --no-prompt-pause  Force the fixed pause off (it is already the default)
      --audio-sync       Speak/alarm synchronously (blocking; default: off)
      --audio-async      Speak/alarm asynchronously via queue (default)
      --parallel-tools   Run independent tool calls concurrently (default: on)
      --no-parallel-tools  Force strictly sequential tool execution
      --max-parallel=<N> Max concurrent tool calls (default: 4)
      --save-log         Save full conversation to disk
      --calibrate        Auto-detect browser selectors
      --test-model       Test current model selectors
      --diagnose=<n>     Why did this model stop working? Every candidate
                         selector, the real DOM, and (with --round-trip) a live
                         send/receive check. Add --headed to watch it.
      --round-trip       With --diagnose: send one message and report the reply
      --no-loom          Disable the project index for this run (on by default)
      --pause=<sec>      Wait this long before each prompt, for the selected model
      --pause=<m>:<sec>  Per-model, e.g. --pause=deepseek:15 --pause=chatgpt:2
      --no-pause         No anti-block pause at all
      --with-ui[=<port>] Serve the local chat page + reverse proxy (CORS, auth,
                         ngrok header) at http://127.0.0.1:1337 for your own use
      --prompt-pause     Use the blanket 10-20s pause for every model
      --probe=<url>      Test an OpenAI-compatible endpoint (llama.cpp, vLLM,
                         Ollama, Colab tunnel): models, then one completion
      --test-model=<n>   Test: deepseek | qwen | chatgpt | gemini | google | sarvam
                         (add --headed to see the window, which Google needs)

${c('1;36', 'SHELL COMPLETIONS')}
      --completion-bash  Print bash completion script
      --completion-zsh   Print zsh completion script
      --completion-fish  Print fish completion script
      --completion-install  Auto-detect shell and show install steps

${c('1;36', 'INFO')}
      --version          Show version
      --summary [sess]   Show run summaries (all, or one session)
      --doctor           One-command health check (Node, Chromium, config, login)
      --diagnostics      Show system info for bug reports
      --diagnostics --copy Copy diagnostics as GitHub markdown
      --cheatsheet       Show quick reference card
      --man              Print man page (roff format)
      --man-install      Show man page installation steps
      --help             Show this help
      --help=<topic>     Help on a specific topic (see TOPICS below)

${c('1;36', 'TOPICS')} (forge --help=<topic>)
  getting-started       First time setup and basic usage
  profiles              Agent profiles explained
  templates             Task templates guide
  plugins               Writing custom plugins
  watch                 Watch mode guide
  performance           Tuning for slow machines
  security              Sandbox and secret masking
  models                Switching between AI models
  resume                Resuming and re-running tasks

${c('1;36', 'SUPPORT')}
      --sponsor          Show sponsorship options
      --no-sponsor-nudge Disable funding reminder this run

${c('1;36', 'LAUNCH')}
      --launch-assets    Print all launch/announcement content
      --launch-assets=<platform>  One platform: product-hunt |
                         hacker-news | twitter | linkedin | dev-to

${c('1;36', 'MORE INFO')}
  Docs:    https://github.com/puneet-swarup/forge-agent
  Config:  ~/.forge-agent/config.json
  Memory:  ~/.forge-agent/memory.json
  History: ~/.forge-agent/history.json
  Plugins: ~/.forge-agent/tools/
`);
}

// ─────────────────────────────────────────────
//  Unified config application
// ─────────────────────────────────────────────

function applyFlagsToConfig(args, config) {
  // Model
  // ── Anti-block pause ──────────────────────────────────────────────────────
  // Per-model, in seconds: --pause=15 sets it for the selected model,
  // --pause=deepseek:15 sets it for one model by name. Local and HTTP models
  // never pause unless named explicitly (PROMPT_PAUSE_SKIP).
  if (args.noPause) {
    config.PROMPT_PAUSE = false;
    config.PROMPT_PAUSE_BY_MODEL = {};
  } else if (args.pauseSeconds !== undefined || args.pauseByModel) {
    const byModel = { ...(config.PROMPT_PAUSE_BY_MODEL || {}), ...(args.pauseByModel || {}) };

    if (args.pauseSeconds !== undefined) {
      const seconds = Number(args.pauseSeconds);
      if (!Number.isFinite(seconds) || seconds < 0) {
        console.error('  --pause needs a number of seconds, e.g. --pause=15');
        process.exit(1);
      }
      byModel[String(args.model || config.MODEL).toLowerCase()] = seconds;
    }

    config.PROMPT_PAUSE_BY_MODEL = byModel;
  }

  // Loom switch. On by default; --no-loom turns it off for a run.
  if (args.noLoom) {
    config.LOOM_ENABLED = false;
    process.env.LOOM_ENABLED = '0';
  }

  if (args.model) {
    // An unknown model name must fail loudly. config.MODEL rejects a bad value
    // by keeping the previous one, so the run continued on the configured
    // model and answered from the wrong adapter with exit code 0.
    const { resolveModelName } = require('./adapter-factory');
    try {
      config.MODEL = resolveModelName(args.model);
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
  }

  // Local / Colab (Ollama-compatible) adapter configuration
  // These map onto the env vars the adapter already understands, so the
  // adapter stays the single source of truth.
  if (args.modelUrl) {
    config.OLLAMA_BASE_URL = String(args.modelUrl).trim();
    process.env.OLLAMA_BASE_URL = config.OLLAMA_BASE_URL;
  }
  if (args.apiKey) {
    config.OLLAMA_API_KEY = String(args.apiKey).trim();
    process.env.OLLAMA_API_KEY = config.OLLAMA_API_KEY;
  }
  if (args.localModel) {
    config.OLLAMA_MODEL = String(args.localModel).trim();
    process.env.OLLAMA_MODEL = config.OLLAMA_MODEL;
  }
  if (args.localPort) {
    config.LOCAL_CHAT_PORT = Number(args.localPort);
  }

  // Profile - APPLY PROFILE FIRST so flags can override it
  if (args.profile) {
    try {
      const { getProfile, applyProfile } = require('./profiles');
      const profile = getProfile(args.profile);
      const updated = applyProfile(profile, config);
      Object.assign(config, updated);
    } catch (e) {
      logger.warn(`Could not apply profile "${args.profile}": ${e.message}`);
    }
  } else if (config.ACTIVE_PROFILE) {
    // Re-apply current profile to ensure defaults are set
    try {
      const { getProfile, applyProfile } = require('./profiles');
      const profile = getProfile(config.ACTIVE_PROFILE);
      const updated = applyProfile(profile, config);
      Object.assign(config, updated);
    } catch (e) {}
  }

  // Resource budget (src/budget.js)
  if (args.maxIterations != null && args.maxIterations !== '') {
    const n = Number(args.maxIterations);
    if (Number.isFinite(n) && n > 0) config.MAX_ITERATIONS = Math.floor(n);
  }
  if (args.maxRuntime != null && args.maxRuntime !== '') {
    // Accept "90" (minutes), "90m", "30s" or "2h".
    const m = String(args.maxRuntime).trim().match(/^(\d+(?:\.\d+)?)\s*([smh]?)$/i);
    if (m) {
      const mult = { s: 1000, m: 60_000, h: 3_600_000, '': 60_000 }[m[2].toLowerCase()];
      const ms = Number(m[1]) * mult;
      if (Number.isFinite(ms) && ms > 0) config.MAX_RUNTIME_MS = ms;
    }
  }
  if (args.maxToolCalls != null && args.maxToolCalls !== '') {
    const n = Number(args.maxToolCalls);
    if (Number.isFinite(n) && n > 0) config.MAX_TOOL_CALLS = Math.floor(n);
  }

  // Timeout
  if (args.noTimeout) {
    config.RESPONSE_TIMEOUT = 0;
  } else if (args.timeout) {
    config.RESPONSE_TIMEOUT = parseInt(args.timeout) * 1000;
  }

  // Tool timeout
  if (args.toolTimeout) {
    config.TOOL_TIMEOUT = parseInt(args.toolTimeout) * 1000;
  }

  // Browser
  if (args.headless !== undefined && args.headless !== false) config.HEADLESS = true;
  if (args.noTui !== undefined && args.noTui !== false) config.NO_TUI = true;
  if (args.compact !== undefined && args.compact !== false) config.COMPACT_OUTPUT = true;
  if (args.debug !== undefined && args.debug !== false) config.DEBUG = true;
  if (args.noPromptPause !== undefined && args.noPromptPause !== false) config.PROMPT_PAUSE = false;
  if (args.promptPause === true) config.PROMPT_PAUSE = true;

  // Memory / Cache
  if (args.noMemory !== undefined && args.noMemory !== false) config.MEMORY_ENABLED = false;
  if (args.noCache !== undefined && args.noCache !== false) config.CACHE_ENABLED = false;

  // Output
  if (args.format) {
    try {
      const { SUPPORTED_FORMATS } = require('./formatter');
      if (SUPPORTED_FORMATS.includes(args.format)) {
        config.OUTPUT_FORMAT = args.format;
      }
    } catch (e) {}
  }
  if (args.outputFile) config.OUTPUT_FILE = args.outputFile;
  if (args.timestamp !== undefined && args.timestamp !== false) config.OUTPUT_TIMESTAMP = true;

  // Sponsor
  if (args.noSponsorNudge !== undefined && args.noSponsorNudge !== false) config.DISABLE_SPONSOR_NUDGE = true;

  // Planning
  if (args.plan !== undefined && args.plan !== false) config.PLANNING_MODE = true;

  // Audio async/sequential (Items 3 & 4)
  if (args.audioSync === true)  process.env.FORGE_AUDIO_SYNC = '1';
  if (args.audioAsync === true) delete process.env.FORGE_AUDIO_SYNC;

  // Parallel tool groups (Item 5)
  if (args.parallelTools === true)  config.PARALLEL_TOOL_CALLS = true;
  if (args.parallelTools === false) config.PARALLEL_TOOL_CALLS = false;
  if (args.maxParallel != null && args.maxParallel !== '') {
    const n = parseInt(args.maxParallel, 10);
    if (Number.isInteger(n) && n >= 1) config.MAX_PARALLEL_TOOL_CALLS = n;
  }
  if (args.think !== undefined && args.think !== false) config.SHOW_THINKING = true;

  // Security
  if (args.auditLog !== undefined && args.auditLog !== false) config.AUDIT_LOG = true;
  if (args.strictSandbox !== undefined && args.strictSandbox !== false) config.STRICT_SANDBOX = true;

  return config;
}

// ─────────────────────────────────────────────
//  Interactive Mode Entry Point
// ─────────────────────────────────────────────

// ─────────────────────────────────────────────
//  Phase 3: --auto TODO loop
// ─────────────────────────────────────────────

/**
 * Run every open FORGE_TODO.md item, one at a time, unattended.
 * Ticks each item done on success and halts on the first failure so the TODO
 * file stays accurate for the next run.
 */
async function runAutoTodoLoop(agent, config, args, logger) {
  const { readTodo, markTodoDone } = require('./todo-manager');
  const projectDir = config.WORKING_DIR || process.cwd();

  let todo = readTodo(projectDir);
  if (!todo || todo.open.length === 0) {
    logger.warn('\n🤖 --auto: no open FORGE_TODO.md items. Nothing to do.\n');
    return;
  }

  logger.info(`\n🤖 --auto: ${todo.open.length} open item(s) to process.\n`);

  let completed = 0;
  // Re-read the file each iteration so the queue reflects reality.
  while (true) {
    todo = readTodo(projectDir);
    const next = todo && todo.open.length > 0 ? todo.open[0] : null;
    if (!next) break;

    logger.info(`\n▶ [${completed + 1}] ${next.text}\n`);

    let ok = true;
    try {
      await agent.run(next.text, null);
    } catch (err) {
      ok = false;
      logger.warn(`  Item failed: ${err.message}`);
    }

    if (!ok) {
      logger.warn(`\n⏸ --auto halted on failure at: "${next.text}" (left open for retry).\n`);
      break;
    }

    try { markTodoDone(projectDir, next.text); } catch (_) {}
    completed++;
    logger.dim(`  Marked done: "${next.text}"`);
  }

  logger.info(`\n✅ --auto finished. ${completed} item(s) completed.\n`);
  // Return so main() can shut down cleanly.
  return completed;
}

/**
 * Run open FORGE_TODO.md items through a concurrency-capped pool of child
 * agents. Each item runs in its own session/profile, so independent items make
 * real progress in parallel. On completion, each successful item is ticked in
 * the TODO file.
 */
async function runParallelTodoPool(agent, config, args, logger) {
  const { readTodo, markTodoDone } = require('./todo-manager');
  const { runPool } = require('./worker-pool');
  const projectDir = config.WORKING_DIR || process.cwd();

  const todo = readTodo(projectDir);
  if (!todo || todo.open.length === 0) {
    logger.warn('\n--parallel: no open FORGE_TODO.md items. Nothing to do.\n');
    return 0;
  }

  const tasks = todo.open.map(i => i.text);
  const maxParallel = parseInt(args.maxParallel, 10) || config.MAX_PARALLEL_TOOL_CALLS || 3;
  logger.info(`\n--parallel: ${tasks.length} open item(s), up to ${maxParallel} at once.\n`);

  const sessionPrefix = process.env.FORGE_SESSION_NAME || 'worker';
  const { results } = await runPool(tasks, {
    maxParallel,
    cwd: projectDir,
    sessionPrefix: sessionPrefix + '-auto',
    quiet: false,
    stopOnError: false,
    onEvent: (e) => {
      if (e.type === 'start')  logger.info(`  > [${e.index + 1}] ${e.task}`);
      if (e.type === 'done')   logger.dim(`    done: ${e.task}`);
      if (e.type === 'fail')   logger.warn(`    failed: ${e.task} (exit ${e.result.code})`);
    },
  });

  // Tick the items that succeeded.
  let ticked = 0;
  for (const r of results) {
    if (r.ok) { try { markTodoDone(projectDir, r.task); ticked++; } catch (_) {} }
  }

  logger.info(`\n--parallel finished. ${ticked} item(s) completed.\n`);
  return ticked;
}

async function startInteractiveMode(agent, config) {
  try {
    const { CommandRouter } = require('./commands');
    const { runInteractiveLoop } = require('./input-handler');

    const router = new CommandRouter({
      config,
      agent,
      logger,
      history: agent.history || null,
      memory : agent.memory  || null,
    });

    logger.header('Interactive Mode');
    logger.info('Working directory: ' + (config.WORKING_DIR || process.cwd()));
    logger.info('Model: ' + (config.MODEL || 'deepseek'));

    await runInteractiveLoop({
      config,
      logger,

      onTask: async (task) => {
        await agent.run(task);
      },

      onCommand: async (input) => {
        return await router.execute(input);
      },

      onNewChat: async () => {
        if (agent.browser) {
          await agent.browser.newChat();
        }
      },

      onExit: () => {
        logger.info('Goodbye!');
      },
    });
  } catch (err) {
    logger.error('Interactive mode failed: ' + err.message);
    if (config.DEBUG) console.error(err.stack);
  }
}

// ─────────────────────────────────────────────
//  Main
// ─────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv);

  // ── Unrecognised flags ────────────────────────────────────────────────────
  // Report them instead of ignoring them. `--model=gemini` was silently dropped
  // for as long as it was, and a typo should cost a line of output, not an hour
  // of debugging a run that used the wrong model.
  if (Array.isArray(args._unknown) && args._unknown.length > 0) {
    const names = [...new Set(args._unknown)];
    // In --ask mode stdout carries the reply and nothing else, so this report
    // goes to stderr there (logger writes to stdout).
    const inAsk = Boolean(args.ask || args.askPrompt !== null || args.chat);
    const warn = inAsk ? (m) => process.stderr.write(m + '\n') : (m) => logger.warn(m);
    const dim  = inAsk ? (m) => process.stderr.write(m + '\n') : (m) => logger.dim(m);
    warn(`Ignoring unrecognised flag${names.length === 1 ? '' : 's'}: ${names.join(', ')}`);

    const suggestion = closestFlags(names);
    if (suggestion.length > 0) {
      dim(`  Did you mean: ${suggestion.join(', ')}?`);
    }
    dim('  Run forge-agent --help for the full list.');
  }

  // ── Instance listing (Item 6) ──────────────────────────────────────────────
  // ── Dashboard: a local web view of everything Forge is doing ─────────────
  if (args.dashboard) {
    try {
      const { createDashboardServer } = require('./dashboard/server');
      const port = Number(args.port) || 7777;
      const { url, close } = createDashboardServer({ port });

      console.log('');
      console.log(`  Dashboard  ${url}`);
      console.log(`  Token      required in the URL — do not share the link`);
      console.log('  Loopback only (127.0.0.1). Ctrl+C to stop.');
      console.log('');

      const stop = () => { try { close(); } catch (_) {} process.exit(0); };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      return;   // the http server keeps the process alive
    } catch (e) {
      console.error('Could not start the dashboard: ' + e.message);
      process.exit(1);
    }
  }

  if (args.listInstances) {
    try {
      const registry = require('./session-registry');
      const instances = registry.listInstances({ prune: true });
      if (args.json) {
        console.log(JSON.stringify(instances, null, 2));
      } else {
        console.log('');
        console.log(registry.formatInstanceTable(instances, process.stdout.isTTY !== false));
        console.log('');
      }
    } catch (e) {
      console.error('Could not list instances: ' + e.message);
      process.exit(1);
    }
    process.exit(0);
  }

  // ── Shell Completions ──────────────────────────────────────────────────────
  if (args.completionBash || args.completionZsh || args.completionFish || args.completionInstall) {
    try {
      const { 
          generateBashCompletion, 
          generateZshCompletion, 
          generateFishCompletion, 
          getInstallInstructions 
      } = require('./completions');

      if (args.completionBash)    console.log(generateBashCompletion());
      else if (args.completionZsh) console.log(generateZshCompletion());
      else if (args.completionFish) console.log(generateFishCompletion());
      else if (args.completionInstall) {
        const shell = (process.env.SHELL || '').split('/').pop();
        if (['bash', 'zsh', 'fish'].includes(shell)) {
          if (shell === 'bash') console.log(generateBashCompletion());
          else if (shell === 'zsh') console.log(generateZshCompletion());
          else if (shell === 'fish') console.log(generateFishCompletion());
          console.log(getInstallInstructions(shell));
        } else {
          console.error('Could not auto-detect shell. Please specify --completion-bash, --completion-zsh, or --completion-fish');
        }
      }
    } catch (e) {
      console.error('Completion error: ' + e.message);
    }
    process.exit(0);
  }

  // ── Version ────────────────────────────────────────────────────────────────
  if (args.version) {
    try {
      const pkg = require('../package.json');
      console.log('Forge Agent v' + pkg.version);
    } catch {
      console.log('Forge Agent');
    }
    process.exit(0);
  }

  // ── Help / Documentation ───────────────────────────────────────────────────
  if (args.help || args.cheatsheet || args.man || args.manInstall) {
    try {
      if (typeof args.help === 'string') {
        const { TOPICS } = require('./help-topics');
        const topic = args.help.toLowerCase();
        if (TOPICS[topic]) {
          console.log(TOPICS[topic]());
          process.exit(0);
        } else {
          console.error(`\x1b[31mError: Unknown help topic "${args.help}".\x1b[0m`);
          console.log(`Available topics: ${Object.keys(TOPICS).join(', ')}`);
          process.exit(1);
        }
      }

      if (args.cheatsheet) {
        console.log(`
  ${process.stdout.isTTY ? '\x1b[1;37m🔨 FORGE AGENT — QUICK REFERENCE\x1b[0m' : '🔨 FORGE AGENT — QUICK REFERENCE'}
  ${process.stdout.isTTY ? '\x1b[1;36m══════════════════════════════════════════════════════════\x1b[0m' : '══════════════════════════════════════════════════════════'}
  ${process.stdout.isTTY ? '\x1b[1;37mBASIC\x1b[0m' : 'BASIC'}
    forge-agent "task"              Run a single task
    forge-agent --interactive       Multiple tasks, shared context
    fa "task"                       Short alias

  ${process.stdout.isTTY ? '\x1b[1;37mMODELS & PROFILES\x1b[0m' : 'MODELS & PROFILES'}
    forge-agent --model=chatgpt     Use ChatGPT instead of the default (DeepSeek)
    forge-agent --profile=backend   Backend development mode

  ${process.stdout.isTTY ? '\x1b[1;37mRESUME\x1b[0m' : 'RESUME'}
    forge-agent --resume            Pick and resume a past task
    forge-agent --resume=last       Resume most recent task
    forge-agent --rerun             Re-run most recent task fresh
    forge-agent --history           Browse past tasks

  ${process.stdout.isTTY ? '\x1b[1;37mTEMPLATES\x1b[0m' : 'TEMPLATES'}
    forge-agent --template=add-jest Run a template
    forge-agent --list-templates    See all templates

  ${process.stdout.isTTY ? '\x1b[1;37mOUTPUT\x1b[0m' : 'OUTPUT'}
    forge-agent --format=json "task"      JSON output
    forge-agent --format=markdown "task"  Markdown output
    forge-agent --output=file.md "task"   Save to file

  ${process.stdout.isTTY ? '\x1b[1;37mPERFORMANCE & BUDGET\x1b[0m' : 'PERFORMANCE & BUDGET'}
    forge-agent --no-timeout "task"       No response timeout
    forge-agent --max-iterations=200      Step limit for this run (default 100)
    forge-agent --max-runtime=90          Wall-clock limit (90 = 90m, 30s, 2h)
    forge-agent --max-tool-calls=500      Tool-call limit for this run

  ${process.stdout.isTTY ? '\x1b[1;37mRECOVERY\x1b[0m' : 'RECOVERY'}
    forge-agent --snapshots               List files this project can roll back
    forge-agent --rollback=src/a.js       Restore a file from its snapshot

  ${process.stdout.isTTY ? '\x1b[1;37mWATCH\x1b[0m' : 'WATCH'}
    forge-agent --watch "fix tests"       Re-run on file changes

  ${process.stdout.isTTY ? '\x1b[1;37mSETUP\x1b[0m' : 'SETUP'}
    forge-agent --setup             Config wizard
    forge-agent --help=getting-started    Beginner guide
    forge-agent --help=<topic>            Topic help
    forge-agent --test-model              Verify model selectors work
  ${process.stdout.isTTY ? '\x1b[1;36m══════════════════════════════════════════════════════════\x1b[0m' : '══════════════════════════════════════════════════════════'}
  Topics: getting-started profiles templates plugins
          watch performance security models resume
`);
        process.exit(0);
      }

      if (args.man || args.manInstall) {
        const { generateManPage, generateInstallInstructions } = require('./manpage');
        if (args.manInstall) {
          console.log(generateManPage());
          console.log('\n' + '='.repeat(60) + '\n');
          console.log(generateInstallInstructions());
        } else {
          process.stdout.write(generateManPage() + '\n');
        }
        process.exit(0);
      }

      printHelp();
    } catch (e) {
      console.error('Help error: ' + e.message);
    }
    process.exit(0);
  }

  // ── Apply flags to config ──────────────────────────────────────────────────
  applyFlagsToConfig(args, config);

  // Sync logger with newly applied config
  logger.initTUI(config);

  if (args.workingDir) {
    const resolved = path.resolve(args.workingDir);
    if (!fs.existsSync(resolved)) {
      displayError(Errors.workingDirNotFound(resolved));
      process.exit(1);
    }
    config.WORKING_DIR = resolved;
  }

  // ── Ask mode (--ask): one prompt in, one reply out ────────────────────────
  // Runs before the banner and the interactive fallback: stdout must hold the
  // reply and nothing else (docs/ASK_MODE.md).
  if (args.chat) {
    const { runChatCli } = require('./chat');
    process.exitCode = await runChatCli({ args });
    return;
  }

  if (args.ask || args.askPrompt !== null) {
    const { runAskCli } = require('./ask');
    const askArgs = { ...args, task: args.task || args.askPrompt };
    // exitCode, not process.exit(): stdout to a pipe is asynchronous and an
    // immediate exit truncated a large reply (a 300 KB answer arrived as 64 KB).
    process.exitCode = await runAskCli({ args: askArgs });
    return;
  }

  // ── Clear Memory ───────────────────────────────────────────────────────────
  if (args.clearMemory) {
    try {
      const { MemoryStore } = require('./memory');
      new MemoryStore().clearProjectMemory(config.WORKING_DIR);
      logger.success(`Cleared memory for ${config.WORKING_DIR}`);
    } catch (e) {
      logger.error('Memory clear error: ' + e.message);
    }
    process.exit(0);
  }

  // ── Workspace snapshots ────────────────────────────────────────────────────
  if (args.rollback) {
    try {
      const { Workspace } = require('./workspace');
      const path = require('path');
      const ws = new Workspace({
        root: config.WORKING_DIR,
        snapshotDir: path.join(
          require('./paths').forgePath('snapshots'),
          path.basename(path.resolve(config.WORKING_DIR))
        ),
      });
      const res = ws.rollback(path.resolve(config.WORKING_DIR, args.rollback));
      logger.success(`Restored ${args.rollback} from snapshot`);
      logger.dim(`  ${res.from}`);
    } catch (e) {
      logger.error('Rollback failed: ' + e.message);
      process.exitCode = 1;
    }
    process.exit();
  }

  if (args.snapshots) {
    const fsx = require('fs');
    const pathx = require('path');
    const dir = pathx.join(
      require('./paths').forgePath('snapshots'),
      pathx.basename(pathx.resolve(config.WORKING_DIR))
    );
    if (!fsx.existsSync(dir)) {
      logger.info(`No snapshots for ${config.WORKING_DIR}`);
      logger.dim(`  Snapshots are taken on the first write to a file in a session.`);
    } else {
      const walk = (d, base) => {
        for (const e of fsx.readdirSync(d, { withFileTypes: true })) {
          const full = pathx.join(d, e.name);
          if (e.isDirectory()) { walk(full, base); continue; }
          const rel = pathx.relative(base, full).replace(/\.bak$/, '');
          logger.info(`  ${rel}`);
        }
      };
      logger.info(`Snapshots for ${config.WORKING_DIR}:`);
      walk(dir, dir);
      logger.dim(`  Restore one with: forge-agent --rollback <path>`);
    }
    process.exit();
  }

  // ── Profiles ───────────────────────────────────────────────────────────────
  if (args.listProfiles) {
    try {
      const { listProfiles } = require('./profiles');
      logger.header('Available Agent Profiles');
      listProfiles().forEach(p => {
        console.log(`  \x1b[36m${p.name.padEnd(14)}\x1b[0m — ${p.description}`);
      });
    } catch (e) {
      logger.error('Profile list error: ' + e.message);
    }
    process.exit(0);
  }

  if (args.customProfile) {
    try {
      const { loadCustomProfile, applyProfile } = require('./profiles');
      const result = loadCustomProfile(args.customProfile);
      if (!result.success) {
        console.error(`\x1b[31mError: ${result.error}\x1b[0m`);
        process.exit(1);
      }
      Object.assign(config, applyProfile(result.profile, config));
    } catch (e) {
      logger.error('Custom profile error: ' + e.message);
    }
  }

  // ── New Plugin ─────────────────────────────────────────────────────────────
  if (args.newPlugin) {
    try {
      const { createPluginStub } = require('./plugin-loader');
      const pluginPath = path.join(config.PLUGIN_DIR, `${args.newPlugin}.js`);
      fs.mkdirSync(config.PLUGIN_DIR, { recursive: true });
      fs.writeFileSync(pluginPath, createPluginStub(args.newPlugin), 'utf8');
      logger.success(`Created plugin stub: ${pluginPath}`);
    } catch (e) {
      logger.error('Plugin creation error: ' + e.message);
    }
    process.exit(0);
  }

  // ── List Plugins ───────────────────────────────────────────────────────────
  if (args.listPlugins) {
    try {
      const { TOOLS, getLoadedPlugins } = require('./tools');
      logger.header('Loaded Custom Plugins');
      const plugins = getLoadedPlugins();
      
      if (plugins.length === 0) {
        logger.info('No custom plugins loaded.');
      } else {
        for (const name of plugins) {
            logger.info(`${name}: ${TOOLS[name].description}`);
        }
      }
    } catch (e) {
      logger.error('Plugin list error: ' + e.message);
    }
    process.exit(0);
  }

  if (args.listTemplates || args.templateSearch || args.showTemplate) {
    try {
      const { TemplateStore } = require('./templates');
      const store = new TemplateStore();
      
      if (args.showTemplate) {
        const template = store.get(args.showTemplate);
        if (!template) {
          console.error(`\x1b[31mError: Template "${args.showTemplate}" not found.\x1b[0m`);
          process.exit(1);
        }
        logger.header(`Template: ${template.name}`);
        console.log(store.formatTemplate(template, true));
      } else {
        let templates = store.listAll();
        if (args.templateSearch) {
          templates = store.search(args.templateSearch);
          logger.header(`Template Search: "${args.templateSearch}"`);
        } else {
          logger.header('Available Templates');
        }
        console.log(store.formatList(templates));
      }
    } catch (e) {
      logger.error('Template error: ' + e.message);
    }
    process.exit(0);
  }

  if (args.saveTemplate) {
    try {
      if (!args.task) {
        console.error('\x1b[31mError: --save-template requires a task description.\x1b[0m');
        process.exit(1);
      }
      const { TemplateStore } = require('./templates');
      const store = new TemplateStore();
      const result = store.add(args.saveTemplate, args.task, { description: 'Custom template' });
      if (!result.success) {
        console.error(`\x1b[31mError: ${result.error}\x1b[0m`);
        process.exit(1);
      }
      logger.success(`Template "${args.saveTemplate}" saved.`);
    } catch (e) {
      logger.error('Template save error: ' + e.message);
    }
    process.exit(0);
  }

  if (args.removeTemplate) {
    try {
      const { TemplateStore } = require('./templates');
      const store = new TemplateStore();
      const result = store.remove(args.removeTemplate);
      if (!result.removed) {
        console.error(`\x1b[31mError: ${result.error}\x1b[0m`);
        process.exit(1);
      }
      logger.success(`Template "${args.removeTemplate}" removed.`);
    } catch (e) {
      logger.error('Template removal error: ' + e.message);
    }
    process.exit(0);
  }

  if (args.listExamples || args.examples) {
    try {
      const { 
        getExample, 
        listExamples, 
        getCategories, 
        getDifficulties, 
        formatExampleCard, 
        formatExampleList 
      } = require('./examples');

      if (args.listExamples) {
        const filter = typeof args.listExamples === 'string' ? args.listExamples.toLowerCase() : null;
        let examples = listExamples();
        
        if (filter) {
          if (getCategories().includes(filter)) {
            examples = listExamples({ category: filter });
          } else if (getDifficulties().includes(filter)) {
            examples = listExamples({ difficulty: filter });
          }
        }
        
        logger.header(filter ? `Examples: ${filter}` : 'All Example Projects');
        examples.forEach(e => {
          console.log(`${e.id.padEnd(25)} ${e.title.padEnd(40)} (${e.category}/${e.difficulty})`);
        });
        process.exit(0);
      }

      if (args.examples) {
        if (!process.stdin.isTTY) {
          logger.warn('Non-TTY environment detected. Interactive examples disabled.');
          process.exit(0);
        }
        const readline = require('readline');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        
        const runExample = async (example) => {
          console.log('\n' + formatExampleCard(example));
          const answer = await new Promise(resolve => rl.question(`\nRun this example in current directory? (y/N): `, resolve));
          if (answer.toLowerCase() === 'y') {
            args.task = example.task;
            args.profile = example.profile;
            // Re-apply config with new profile
            applyFlagsToConfig(args, config);
            return true;
          }
          return false;
        };

        if (typeof args.examples === 'string') {
          const example = getExample(args.examples);
          if (!example) {
            console.error(`\x1b[31mError: Example "${args.examples}" not found.\x1b[0m`);
            rl.close();
            process.exit(1);
          }
          const confirmed = await runExample(example);
          rl.close();
          if (!confirmed) process.exit(0);
        } else {
          // Interactive mode
          let currentCategory = 'All';
          let searchTerm = null;
          
          while (true) {
            console.clear();
            console.log(`\x1b[1;36m🗂  Forge Agent — Example Projects Gallery\x1b[0m\n`);
            
            const cats = ['All', ...getCategories()];
            console.log(`Categories: ${cats.map(c => c === currentCategory ? `\x1b[1;37m[${c}]\x1b[0m` : c).join(' | ')}`);
            
            const examples = listExamples({ 
              category: currentCategory === 'All' ? null : currentCategory,
              search: searchTerm
            });
            
            console.log('\n' + formatExampleList(examples));
            console.log(`\n\x1b[90m(Type category name to filter, 's' to search, or 'q' to quit)\x1b[0m`);
            
            const input = await new Promise(resolve => rl.question(`\n\x1b[1mEnter number, category, 's', or 'q':\x1b[0m `, resolve));
            const choice = input.trim().toLowerCase();
            
            if (choice === 'q' || choice === 'cancel') {
              rl.close();
              process.exit(0);
            }
            
            if (choice === 's') {
              searchTerm = await new Promise(resolve => rl.question(`Search term: `, resolve));
              continue;
            }
            
            if (cats.map(c => c.toLowerCase()).includes(choice)) {
              currentCategory = cats.find(c => c.toLowerCase() === choice);
              searchTerm = null;
              continue;
            }
            
            const num = parseInt(choice);
            if (!isNaN(num) && num > 0 && num <= examples.length) {
              const confirmed = await runExample(examples[num - 1]);
              if (confirmed) {
                rl.close();
                break; 
              }
              continue;
            }
          }
        }
      }
    } catch (e) {
      logger.error('Examples error: ' + e.message);
      process.exit(1);
    }
  }

  // ── Template Execution ───────────────────────────────────────────────────
  let templateName = null;
  if (args.template) {
    try {
      const { TemplateStore } = require('./templates');
      const store = new TemplateStore();
      let vars = {};
      if (args.vars) {
        try { vars = JSON.parse(args.vars); }
        catch {
          console.error('\x1b[31mError: Invalid JSON in --vars.\x1b[0m');
          process.exit(1);
        }
      }
      
      const task = store.resolveTask(args.template, vars);
      if (!task) {
        console.error(`\x1b[31mError: Template "${args.template}" not found.\x1b[0m`);
        process.exit(1);
      }
      args.task = task;
      templateName = args.template;
      
      console.log(`\n\x1b[36m🔨 Running template: ${args.template}\x1b[0m`);
      console.log(`\x1b[90mTask: ${task.slice(0, 100)}...\x1b[0m\n`);
    } catch (e) {
      logger.error('Template execution error: ' + e.message);
      process.exit(1);
    }
  }

  // ── History / Resume / Rerun ──────────────────────────────────────────────
  if (args.historyStats) {
    try {
      const { HistoryStore } = require('./history');
      const store = new HistoryStore();
      logger.header('Task History Statistics');
	  console.log(store.formatStats(store.getStats(
        config.WORKING_DIR,
        process.env.FORGE_ROLE || null,
        process.env.FORGE_SESSION_NAME || null
      )));
    } catch (e) {
      logger.error('History stats error: ' + e.message);
    }
    process.exit(0);
  }

  if (args.historyClear) {
    try {
      if (!process.stdin.isTTY) {
        logger.warn('Non-TTY environment detected. History clear requires interactive confirmation.');
        process.exit(1);
      }
      const readline = require('readline');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise(resolve => rl.question('\x1b[33mAre you sure you want to clear all history? (y/N): \x1b[0m', resolve));
      rl.close();
      if (answer.toLowerCase() === 'y') {
        const { HistoryStore } = require('./history');
        new HistoryStore().clearHistory();
        logger.success('Task history cleared.');
      } else {
        logger.info('Clear history cancelled.');
      }
    } catch (e) {
      logger.error('History clear error: ' + e.message);
    }
    process.exit(0);
  }

  if (args.resume || args.rerun || args.history || args.historySearch) {
    try {
      const { HistoryStore } = require('./history');
      const { 
        selectFromHistory, 
        promptResumeAction, 
      } = require('./session-resume');
      
      const store = new HistoryStore();
      let selectedEntry = null;

      if (args.resume === 'last' || args.rerun === 'last') {
		selectedEntry = store.getRecent(1, {
          role:    process.env.FORGE_ROLE || null,
          session: process.env.FORGE_SESSION_NAME || null,
        })[0];
        if (!selectedEntry) {
          logger.warn('No task history found. Run a task first.');
          process.exit(0);
        }
      } else if (typeof args.resume === 'string' || typeof args.rerun === 'string') {
        const id = args.resume || args.rerun;
        selectedEntry = store.getById(id) || store.findByPartialId(id);
        if (!selectedEntry) {
          logger.error(`Task ID not found: ${id}`);
          process.exit(1);
        }
      } else if (args.history || args.historySearch || args.resume === true) {
		const entries = store.getEntries({ 
          limit: args.history || 20, 
          search: args.historySearch,
          role:    process.env.FORGE_ROLE || null,
          session: process.env.FORGE_SESSION_NAME || null,
        });

        if (entries.length === 0) {
          logger.warn('No task history found.');
          process.exit(0);
        }

        if (args.historySearch) {
          logger.header(`History Search: "${args.historySearch}"`);
        } else {
          logger.header(`Last ${entries.length} History Entries`);
        }

        // Display compact list
        entries.forEach((e, i) => console.log(store.formatCompact(e, i)));

        if (!args.noInteractive && !args.historySearch) {
          if (!process.stdin.isTTY) {
            logger.warn('Non-TTY environment detected. Interactive resume disabled.');
            process.exit(0);
          }
          selectedEntry = await selectFromHistory(entries);
        } else {
          process.exit(0);
        }
      }

      if (selectedEntry) {
        // Apply working directory override if dir no longer exists
        if (selectedEntry.workingDir && !fs.existsSync(selectedEntry.workingDir)) {
          logger.warn(`⚠ Original directory not found: ${selectedEntry.workingDir}`);
          logger.warn(`   Using current directory instead: ${config.WORKING_DIR}`);
        } else if (selectedEntry.workingDir && !args.workingDir) {
          config.WORKING_DIR = selectedEntry.workingDir;
        }

        if (args.rerun) {
          logger.info(`🔄 Re-running: "${selectedEntry.task}"`);
          args.task = selectedEntry.task;
          args.interactive = false;
        } else {
          if (!process.stdin.isTTY) {
            logger.warn('Non-TTY environment detected. Interactive resume action disabled.');
            process.exit(0);
          }
          const { action, task, context } = await promptResumeAction(selectedEntry);
          if (action === 'cancel') process.exit(0);
          
          if (action === 'rerun') {
            logger.info(`🔄 Re-running: "${task}"`);
            args.task = task;
            args.interactive = false;
          } else {
            // Action is continue or modify
            args.task = task;
            args.interactive = true; // Resume always uses interactive
            args.resumeContext = {
              task: task,
              context: context,
              entry: selectedEntry
            };
          }
        }
      }
    } catch (err) {
      logger.warn(`Resume failed: ${err.message}. Falling through to normal mode.`);
    }

    // If we have a task now, we continue. If not, we might have exited or need to start fresh.
    if (!args.task && !args.interactive && !args.resume) {
       process.exit(0);
    }
  }

  // ── Benchmarking ─────────────────────────────────────────────────────────
  if (args.benchmark || args.benchmarkCompare) {
    try {
      const { 
        BenchmarkSuite, 
        formatReport, 
        saveReport, 
        loadLastReport, 
        compareReports 
      } = require('./benchmark');

      if (args.benchmarkCompare) {
        const reports = loadLastReport();
        if (!reports || !reports.current || !reports.previous) {
          console.error('\x1b[31mError: Need at least two reports to compare.\x1b[0m');
          process.exit(1);
        }
        const comparisons = compareReports(reports.current, reports.previous);

        console.log(`\n\x1b[1;36m📊 Benchmark Comparison — Current vs Previous\x1b[0m`);
        console.log(`\x1b[90m${'─'.repeat(70)}\x1b[0m`);
        console.log(`\x1b[1m${'Benchmark'.padEnd(30)} ${'Current'.padStart(10)} ${'Previous'.padStart(10)} ${'Change'.padStart(10)}\x1b[0m`);

        comparisons.forEach(c => {
          const icon = c.improved ? '\x1b[32m✅ faster\x1b[0m' : (c.changePct < -10 ? '\x1b[31m❌ slower\x1b[0m' : '\x1b[33m(slightly slower)\x1b[0m');
          const color = c.improved ? '\x1b[32m' : (c.changePct < -10 ? '\x1b[31m' : '\x1b[33m');
          const change = `${c.changePct > 0 ? '+' : ''}${c.changePct}%`;
          console.log(`${c.name.padEnd(30)} ${String(c.currentMs.toFixed(2) + 'ms').padStart(10)} ${String(c.previousMs.toFixed(2) + 'ms').padStart(10)} ${color}${change.padStart(10)}\x1b[0m ${icon}`);
        });
        console.log(`\x1b[90m${'─'.repeat(70)}\x1b[0m\n`);
        process.exit(0);
      }

      const suite = new BenchmarkSuite({ 
        iterations: args.benchmarkIterations,
        name: typeof args.benchmark === 'string' ? `${args.benchmark} performance` : 'Core Performance'
      });

      const categories = ['parser', 'tools', 'search', 'truncation', 'memory'];
      const selectedCat = typeof args.benchmark === 'string' ? args.benchmark.toLowerCase() : null;

      for (const cat of categories) {
        if (!selectedCat || selectedCat === cat) {
          try {
            const register = require(`./benchmarks/${cat}.bench`);
            register(suite);
          } catch (err) {
            if (selectedCat) {
              console.error(`\x1b[31mError: Benchmark category "${cat}" not found.\x1b[0m`);
              process.exit(1);
            }
          }
        }
      }

      if (suite.benchmarks.length === 0) {
        console.error(`\x1b[31mError: No benchmarks found matching "${args.benchmark}".\x1b[0m`);
        process.exit(1);
      }

      console.log(`\n\x1b[1;36m🚀 Running benchmarks (${suite.iterations} iterations)... \x1b[0m`);

      const report = await suite.run();

      if (args.benchmarkJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatReport(report));
      }

      const savedPath = saveReport(report, args.benchmarkSave);
      if (savedPath && !args.benchmarkJson) {
        console.log(`\x1b[90mReport saved to: ${savedPath}\x1b[0m\n`);
      }
    } catch (err) {
      console.error(`\x1b[31mBenchmark suite failed: ${err.message}\x1b[0m`);
      process.exit(1);
    }

    process.exit(0);
  }

  // ── Diagnostics ──────────────────────────────────────────────────────────
  if (args.summary) {
    try {
      const rs = require('./run-summary');
      if (typeof args.summary === 'string') {
        const s = rs.readSummary(args.summary);
        if (!s) { console.log('No summary found for session: ' + args.summary); process.exit(1); }
        console.log('');
        console.log(rs.renderMarkdown(s));
      } else {
        const all = rs.listSummaries();
        if (all.length === 0) { console.log('No run summaries yet. Complete a run first.'); process.exit(0); }
        console.log('');
        console.log('Run summaries (newest first):');
        for (const s of all) {
          console.log('  ' + String(s.session).padEnd(20) + ' ' + String(s.status).padEnd(10) + ' ' + s.duration + '  ' + String(s.task).slice(0, 50));
        }
        console.log('');
      }
    } catch (e) {
      console.error('Summary error: ' + e.message);
      process.exit(1);
    }
    process.exit(0);
  }

  if (args.doctor) {
    try {
      const { runDoctor, formatDoctor } = require('./doctor');
      const report = runDoctor();
      console.log(formatDoctor(report));
      process.exit(report.worst === 'fail' ? 1 : 0);
    } catch (e) {
      console.error('Doctor error: ' + e.message);
      process.exit(2);
    }
  }

  if (args.diagnostics) {
    try {
      const { generateDiagnostics, formatDiagnostics, formatDiagnosticsMarkdown } = require('./diagnostics');
      const report = generateDiagnostics();

      if (args.copy) {
        const markdown = formatDiagnosticsMarkdown(report);
        console.log('\n' + markdown + '\n');

        try {
          const { writeClipboard } = require('./clipboard');
          writeClipboard(markdown);
          logger.success('Diagnostics copied to clipboard!');
        } catch (err) {
          logger.warn('Failed to copy to clipboard. Please copy the output above manually.');
        }
      } else {
        console.log('\n' + formatDiagnostics(report) + '\n');
      }
    } catch (e) {
      console.error('Diagnostics error: ' + e.message);
    }
    process.exit(0);
  }

  // ── Security Posture ─────────────────────────────────────────────────────
  if (args.security) {
    try {
      const { generateSecurityReport, formatSecurityReport, BLOCKED_PATHS, BLOCKED_COMMANDS } = require('./security');
      const report = generateSecurityReport();
      
      if (args.verbose) {
        console.log('\n' + formatSecurityReport(report));
        console.log('\nBlocked Paths:');
        BLOCKED_PATHS.forEach(p => console.log(`  - ${p}`));
        console.log('\nBlocked Commands:');
        BLOCKED_COMMANDS.forEach(c => console.log(`  - ${c}`));
        console.log('');
      } else {
        console.log('\n' + formatSecurityReport(report) + '\n');
      }
    } catch (e) {
      console.error('Security report error: ' + e.message);
    }
    process.exit(0);
  }

  // ── Sponsorship ──────────────────────────────────────────────────────────
  if (args.sponsor) {
    try {
      const { SponsorNudge } = require('./sponsor');
      const nudge = new SponsorNudge(null, config);
      console.log('\n' + nudge.formatSponsorPage() + '\n');
    } catch (e) {
      console.error('Sponsor error: ' + e.message);
    }
    process.exit(0);
  }

  // ── Launch Assets ────────────────────────────────────────────────────────
  if (args.launchAssets) {
    try {
      const { generateLaunchKit, formatLaunchAsset, formatAllLaunchAssets } = require('./launch-assets');
      
      if (args.launchAssets === true) {
        console.log('\n' + formatAllLaunchAssets());
      } else {
        const kit = generateLaunchKit();
        const platform = args.launchAssets.toLowerCase();
        
        const keyMap = {
          'product-hunt': 'productHunt',
          'hacker-news' : 'hackerNews',
          'twitter'     : 'twitter',
          'linkedin'    : 'linkedin',
          'dev-to'      : 'devTo'
        };
        
        const key = keyMap[platform];
        if (key && kit[key]) {
          console.log('\n' + formatLaunchAsset(key, kit[key]));
        } else {
          console.error(`\x1b[31mError: Unknown platform "${platform}".\x1b[0m`);
          console.log('Available platforms: product-hunt, hacker-news, twitter, linkedin, dev-to');
          process.exit(1);
        }
      }
    } catch (e) {
      console.error('Launch assets error: ' + e.message);
    }
    process.exit(0);
  }

  // ── Model Selector Test ──────────────────────────────────────────────────
  // ── The local chat page and its reverse proxy ────────────────────────────
  // Not needed by the agent (Node has no CORS), needed by you: a same-origin
  // page that reaches a remote endpoint through a proxy which sets the ngrok
  // skip header, carries the bearer token, and answers preflight.
  if (args.withUi) {
    const { startLocalChatServer } = require('./local-chat-server');
    const port = Number.isInteger(Number(args.withUi)) ? Number(args.withUi) : undefined;

    try {
      const ui = await startLocalChatServer({
        port,
        upstream: args.modelUrl || config.OLLAMA_BASE_URL,
        apiKey: args.apiKey || config.OLLAMA_API_KEY,
        model: config.OLLAMA_MODEL,
      });

      logger.info(`Local chat UI: ${ui.url}`);
      logger.dim(`  proxying to ${ui.upstream || '(no upstream configured)'}`);
      logger.dim('  Ctrl+C to stop.');

      // Serve until interrupted. A task, if one was given, is run by the normal
      // path after this block returns; the page stays up for the whole run.
      await new Promise((resolve) => {
        process.once('SIGINT', resolve);
        process.once('SIGTERM', resolve);
      });

      await ui.close();
      process.exit(0);
    } catch (err) {
      console.error(`  Could not start the local chat UI: ${err.message}`);
      process.exit(1);
    }
  }

  // ── Endpoint probe: for the HTTP-backed models, which have no UI to look at ──
  if (args.probe) {
    const { probeEndpoint, formatProbe } = require('./endpoint-probe');
    const target = typeof args.probe === 'string' ? args.probe : args.modelUrl;

    if (!target) {
      console.error('  --probe needs an endpoint: --probe=<url> or --model-url=<url>');
      process.exit(1);
    }

    console.log(`\n  Probing ${target}`);
    const report = await probeEndpoint(target, {
      apiKey: args.apiKey || process.env.OLLAMA_API_KEY || process.env.SARVAM_API_KEY,
      model: args.ollamaModel || process.env.OLLAMA_MODEL,
    });

    console.log(formatProbe(report));
    process.exit(report.ok ? 0 : 1);
  }

  // ── Selector diagnostics ──────────────────────────────────────────────────
  // Answers "why did it stop working", not just "is it working": every candidate
  // selector with its match count, the real buttons and editables on the page,
  // and an optional live round trip.
  if (args.diagnose) {
    // Precedence: --diagnose=<model> > --model=<model> > the saved default.
    // Reading config.MODEL alone ignored --model entirely, so
    // `--model=sarvam --diagnose` diagnosed whatever the config file happened to
    // hold — on a live run, ChatGPT.
    const modelName = (typeof args.diagnose === 'string' && args.diagnose)
      || args.model
      || config.MODEL;
    const { getModelDisplayName, getModelUrl } = require('./adapter-factory');
    const diagnose = require('./diagnose');

    console.log('');
    console.log(`  Selector diagnostics — ${getModelDisplayName(modelName)}`);
    console.log(`  ${getModelUrl(modelName)}`);
    console.log('');

    config.MODEL = modelName;
    config.HEADLESS = !args.headed;

    let agent;
    try {
      const ForgeAgent = require('./agent');
      agent = new ForgeAgent({});

      logger.thinking('Launching browser...');
      await agent.init();
      logger.clearLine();

      const page = agent.browser.page;
      const adapter = agent.browser.adapter;

      await page.waitForTimeout(3000);

      const selectors = await diagnose.probeSelectors(page, adapter);
      const dom = await diagnose.probeDom(page);

      // The send control usually only exists once the composer has text, so an
      // empty-composer probe reports a false "not found".
      const sendWithText = await diagnose.probeSendWithText(page, adapter);

      let roundTrip = null;
      let messages = null;
      let responseAfterReply = null;
      if (args.roundTrip) {
        const started = Date.now();
        roundTrip = { sent: false, detected: false, elapsedMs: null, reply: null, error: null };
        try {
          await adapter.sendMessage('Reply with exactly: OK');
          roundTrip.sent = true;
          const reply = await adapter.waitForResponse();
          roundTrip.detected = Boolean(reply && String(reply).trim());
          roundTrip.reply = reply ? String(reply).trim() : null;
          roundTrip.elapsedMs = Date.now() - started;

          // Now that a reply exists, find out which container holds it — and
          // re-check the response selectors, which cannot match on an empty
          // chat. Reporting "NONE of 9 matched" there was a false negative.
          await page.waitForTimeout(1500);
          messages = await diagnose.probeMessages(page);
          const after = await diagnose.probeSelectors(page, adapter);
          responseAfterReply = after.response;
        } catch (err) {
          roundTrip.error = (err && err.message) || String(err);
        }
      }

      console.log(diagnose.formatDiagnostics({
        model: getModelDisplayName(modelName),
        url: dom.url || getModelUrl(modelName),
        selectors,
        dom,
        sendWithText,
        roundTrip,
        messages,
        responseAfterReply,
      }));

      await agent.shutdown();
      process.exit(0);
    } catch (err) {
      logger.clearLine();
      console.error('  Diagnostics failed: ' + err.message);
      try { if (agent) await agent.shutdown(); } catch (_) {}
      process.exit(1);
    }
  }

  if (args.testModel) {
    try {
      const modelName = (typeof args.testModel === 'string' && args.testModel)
        || args.model
        || config.MODEL;
      const { getModelDisplayName, getModelUrl } = require('./adapter-factory');
      const display = getModelDisplayName(modelName);

      console.log(`\n  \x1b[1;36m🔬 Forge Agent — Model Selector Test\x1b[0m`);
      console.log(`  \x1b[90m${'─'.repeat(40)}\x1b[0m`);
      console.log(`  \x1b[1mModel:\x1b[0m     ${display}`);
      console.log(`  \x1b[1mURL:\x1b[0m       ${getModelUrl(modelName)}`);
      console.log('');

      // Force model in config for this test.
      // Headless is the default because it is faster, but Google and ChatGPT
      // frequently refuse a headless session that they would accept visibly —
      // and a selector test that fails on a login wall tells you nothing about
      // the selectors. `--headed` runs the same test in a real window.
      config.MODEL = modelName;
      config.HEADLESS = !args.headed;
      
      const ForgeAgent = require('./agent');
      const agent = new ForgeAgent();
      
      logger.thinking('Launching browser and loading page...');
      await agent.init();
      await agent.browser.page.waitForTimeout(5000);
      
      const results = await agent.browser.adapter.testSelectors();
      logger.clearLine();

      const formatStatus = (found) => found ? '\x1b[32m✅ found\x1b[0m' : '\x1b[31m✗ not found\x1b[0m';
      
      console.log(`  Input field:    ${formatStatus(results.input)}`);
      console.log(`  Send button:    ${formatStatus(results.send)}`);
      console.log(`  Response area:  ${results.response ? '\x1b[32m✅ found\x1b[0m' : '\x1b[33m⚠  not found (ok — no messages yet)\x1b[0m'}`);
      console.log(`  New chat btn:   ${formatStatus(results.newChat)}`);
      console.log(`\n  \x1b[90m${'─'.repeat(40)}\x1b[0m`);

      if (results.ready) {
        console.log(`  \x1b[1;32mOverall: ✅ READY — model is usable\x1b[0m\n`);
        await agent.shutdown();
        process.exit(0);
      } else {
        console.log(`  \x1b[1;31mOverall: ❌ NOT READY — fix selectors before using this model\x1b[0m`);
        if (results.errors.length > 0) {
          console.log('\n  Errors:');
          results.errors.forEach(e => console.log(`    \x1b[31m✗ ${e}\x1b[0m`));
        }
        console.log('');
        await agent.shutdown();
        process.exit(1);
      }
    } catch (err) {
      logger.clearLine();
      logger.error(`Test failed: ${err.message}`);
      process.exit(1);
    }
  }

  // ── Setup ───────────────────────────────────────────────────
  if (args.setup) {
    try {
      const { runWizard } = require('./wizard');
      await runWizard();
    } catch (e) {
      console.error('Setup error: ' + e.message);
    }
    process.exit(0);
  }

  if (args.configPath) {
    const globalConfigPath = require('./paths').resolveExisting('config.json');
    console.log(globalConfigPath);
    process.exit(0);
  }

  // ── First-time setup hint ────────────────────────────────────────────────
  const globalConfigPath = require('./paths').resolveExisting('config.json');
  if (!fs.existsSync(globalConfigPath) && !args.task && !args.interactive && !args.calibrate) {
    logger.banner();
    console.log('\n\x1b[33mWelcome to Forge Agent!\x1b[0m');
    console.log('It looks like you haven\'t configured the agent yet.');
    console.log('\nRun: \x1b[36mforge-agent --setup\x1b[0m to start the interactive configuration wizard.\n');
    process.exit(0);
  }

  // ── Banner ─────────────────────────────────────────────────────────────────
  logger.banner();
  logger.dim(`Working directory : ${config.WORKING_DIR || process.cwd()}`);
  logger.dim(`Session directory : ${config.SESSION_DIR}`);
  logger.dim(`Model             : ${config.MODEL || 'deepseek'}`);
  logger.dim(`Profile           : ${config.ACTIVE_PROFILE || 'default'}`);
  if (process.env.FORGE_SESSION_NAME) {
    logger.dim(`Session name      : ${process.env.FORGE_SESSION_NAME}`);
  }
  if (process.env.FORGE_ROLE) {
    logger.dim(`Role              : ${process.env.FORGE_ROLE}`);
  }
  if (config.HEADLESS) logger.dim('Browser           : headless mode');
  if (config.DEBUG)    logger.dim('Debug             : ON');
  console.log('');

  // ── Create agent ───────────────────────────────────────────────────────────
  const ForgeAgent = require('./agent');
  const agent = new ForgeAgent({ saveLog: args.saveLog });

  // ── Graceful shutdown handler ──────────────────────────────────────────────
  // Idempotent: Ctrl+C twice used to print "Shutting down..." twice, run
  // agent.shutdown() twice, and surface a browser-closed error on the way out.
  let shuttingDown = false;
  const shutdown = async (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('\nShutting down...');
    try { if (heartbeatHandle) heartbeatHandle.stop(); } catch (_) {}
    try { require('./heartbeat').stop(); } catch (_) {}
    try { require('./session-registry').removeHeartbeat(); } catch (_) {}
    // Child instance: remove its own per-instance task file on clean exit.
    try {
      const tf = process.env.FORGE_TASK_FILE;
      if (tf) require("./spawn-task").cleanupTaskFile(tf);
    } catch (_) {}
    try { await agent.shutdown(); } catch {}
    process.exit(code);
  };

  process.on('SIGINT',  () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  // A closed page during shutdown is not a failure — it is the shutdown
  // working. Reporting it as "Unexpected error" made a clean Ctrl+C look like a
  // crash.
  const isShutdownNoise = (err) => {
    const msg = (err && err.message) || String(err || '');
    return /Target page, context or browser has been closed|browser has been closed|Protocol error/i.test(msg);
  };

  process.on('uncaughtException', async err => {
    if (shuttingDown || isShutdownNoise(err)) {
      if (config.DEBUG) logger.dim('  (ignored during shutdown: ' + ((err && err.message) || err) + ')');
      await shutdown(0);
      return;
    }
    displayError(err);
    if (config.DEBUG) console.error(err.stack);
    await shutdown(1);
  });
  process.on('unhandledRejection', async reason => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    if (shuttingDown || isShutdownNoise(err)) {
      if (config.DEBUG) logger.dim('  (ignored during shutdown: ' + err.message + ')');
      await shutdown(0);
      return;
    }
    displayError(err);
    if (config.DEBUG) console.error(reason);
    await shutdown(1);
  });

  // ── Calibrate mode ─────────────────────────────────────────────────────────
  if (args.calibrate) {
    try {
      logger.header('Calibration Mode — Reading DOM selectors');
      await agent.init();
      await agent.browser.dumpDebugInfo();
      await agent.browser.screenshot();
      logger.info('Done. Check the output above to update selectors in src/browser.js if needed.');
    } catch (e) {
      logger.error('Calibration error: ' + e.message);
    }
    await shutdown(0);
  }

  // ── Validate we have a task or interactive mode ────────────────────────────
  if (!args.interactive && !args.task && !args.auto && !args.parallel) {
    logger.warn('No task provided. Switching to interactive mode...\n');
    args.interactive = true;
  }

  // -- Phase 2/3: detect pending FORGE_TODO.md / SESSION_CONTEXT.md --
  try {
    const { preparePendingWork } = require('./work-startup');
    await preparePendingWork({ args, config, logger });
  } catch (err) {
    if (config.DEBUG) console.error('Pending-work check failed:', err.message);
  }

  let heartbeatHandle = null;

  // -- Launch browser ─────────────────────────────────────────────────────────
  try {
    await agent.init();
    try {
      const heartbeat = require('./heartbeat');
      heartbeatHandle = heartbeat.start({
        status: 'running',
        extra: { model: config.MODEL, profile: config.ACTIVE_PROFILE },
      });
    } catch (_) {}
  } catch (err) {
    displayError(Errors.browserLaunchFailed(err));
    if (config.DEBUG) console.error(err.stack);
    process.exit(1);
  }

  // ── Run ────────────────────────────────────────────────────────────────────
  try {
    if (args.watch) {
      if (!args.task) {
        console.error('\x1b[31mError: --watch requires a task to run on change.\x1b[0m');
        console.log('Example: forge-agent --watch "fix failing tests"');
        process.exit(1);
      }
      
      const { WatchSession } = require('./watcher');
      const session = new WatchSession({
        task: args.task,
        patterns: args.watchPatterns.length > 0 ? args.watchPatterns : ['src/**/*', '*.js', '*.ts', '*.py'],
        agent: agent,
        debounceMs: args.watchDebounce || config.WATCH_DEBOUNCE_MS,
        maxRuns: args.watchMax || config.WATCH_MAX_RUNS,
        cooldownMs: args.watchCooldown || config.WATCH_COOLDOWN_MS
      });
      
      // Cleanup on exit
      const stop = async () => {
        console.log('\nStopping watcher...');
        session.stop();
        await shutdown(0);
      };
      process.removeAllListeners('SIGINT');
      process.removeAllListeners('SIGTERM');
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      
      await session.start();
      return; 
    }

    // Phase 3: --auto runs open FORGE_TODO.md items unattended.
    //  - If an explicit task was given, run just that task once.
    //  - Otherwise loop through ALL open items top-to-bottom, ticking each on
    //    success and halting on the first failure.
    const autoNoExplicitTask = args.auto && !args.task;
    if (args.auto && args.task) {
      // Explicit task + --auto: run once, do not touch the TODO list.
      args.taskWasExplicit = true;
    }

    if (args.interactive) {
      await startInteractiveMode(agent, config);
    } else if (args.parallel) {
      // Phase 5: run open TODO items across a pool of child agents.
      await runParallelTodoPool(agent, config, args, logger);
    } else if (autoNoExplicitTask) {
      await runAutoTodoLoop(agent, config, args, logger);
    } else {
      await agent.run(args.task, templateName);
    }
  } catch (err) {
    displayError(err);
    if (config.DEBUG) console.error(err.stack);
    await shutdown(1);
  }

  await shutdown(0);
}

if (require.main === module) {
  main();
}

module.exports = {
  parseArgs,
  applyFlagsToConfig,
  // Exported so the parser can be tested directly: a flag that is silently
  // dropped is indistinguishable from one that works until a user reports it.
  KNOWN_FLAGS,
  closestFlags,
};
