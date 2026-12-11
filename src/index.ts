#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { agentNames, agents, type AgentName } from './agents.js';
import { applyCredentials, credentialsPath, findRoot, gitPath, loadConfig, loadCredentials, loadPrefs, modelsPrefs, saveCredentials, savePrefs } from './brain.js';
import { DEFAULT_ORDER, providerOrder, providers } from './api.js';
import { agentEdit, agentGuard, agentMenu, agentPost, agentPre, agentPrompt, agentReply, agentStop, gitCommit, gitPush, recordReview, stagedDiff } from './hooks.js';
import { checkUpdate, currentVersion, runUpdate } from './update.js';
import { doctor } from './doctor.js';
import type { HookOutput } from './agents.js';
import { detectLang, t } from './i18n.js';
import { maskDiff, maskSensitiveState } from './masker.js';
import { setModelsLang } from './models.js';
import { applyModelsChange, claudeModels, claudeStart, detectAgents, gitRoot, isSetUp, modelsChange, modelsCommand, planSetup, prefsSaveError, setup, wiredAgents } from './setup.js';
import type { SetupState } from './setupui.js';

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  let s = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

function emit(out: HookOutput) {
  if (out.stdout) process.stdout.write(out.stdout + '\n');
  if (out.stderr.length) process.stderr.write(out.stderr.join('\n') + '\n');
  process.exitCode = out.code;
}

async function runHook(name: string): Promise<HookOutput> {
  const lang = detectLang();
  const debug = (root: string, text: string) => {
    if (process.env.CTO_DEBUG === '1') writeFileSync(join(root, 'debug_stdin.json'), text);
  };
  if (name === 'git-commit') {
    // Read the staged diff ourselves with pinned args. Never touch stdin here: older hook blocks still pipe a diff
    // (ignored, harmless), and an agent's shell may hand us a pipe that never closes.
    const root = findRoot();
    const diff = stagedDiff(process.cwd());
    debug(root, maskDiff(diff));
    return gitCommit(diff, { root, lang });
  }
  const raw = await readStdin();
  if (name === 'git-push') return gitPush(raw, { root: findRoot(), lang });
  const m = /^(claude|cursor|gemini|codex)-(pre|post|stop|edit|reply|start|prompt|guard|menu|agent|models)$/.exec(name);
  if (!m) return { code: 0, stderr: [] };
  const agent = agents[m[1] as AgentName];
  let input: any = {};
  try { input = JSON.parse(raw); } catch { /* fail-open below */ }
  const cwd = typeof input?.cwd === 'string' ? input.cwd : process.cwd();
  if (m[2] === 'start') {
    const { brief } = await import('./brief.js');
    const root = findRoot(cwd);
    // Only Claude Code has a start hook; its JSON carries the brief to Claude and the drift line to the user too.
    return m[1] === 'claude' ? claudeStart(root, brief(root, Date.now(), lang), lang) : { code: 0, stdout: brief(root, Date.now(), lang).join('\n'), stderr: [] };
  }
  if (m[2] === 'models') return m[1] === 'claude' ? claudeModels(findRoot(cwd), lang) : { code: 0, stderr: [] };
  if (m[2] === 'agent') return m[1] === 'claude' ? recordReview(input, { root: findRoot(cwd), lang }) : { code: 0, stderr: [] };
  if (m[2] === 'edit') {
    const cwd = typeof input?.cwd === 'string' ? input.cwd : typeof input?.workspace_roots?.[0] === 'string' ? input.workspace_roots[0] : process.cwd();
    return agentEdit(agent.parseEdit?.(input), { root: findRoot(cwd), lang }, agent.transcriptTurns ? undefined : agent.session(input));
  }
  if (m[2] === 'reply') {
    if (!agent.parseReply) return { code: 0, stderr: [] };
    const reply = agent.parseReply(input);
    return agentReply(reply, { root: findRoot(reply.cwd ?? process.cwd()), lang });
  }
  if (m[2] === 'stop') {
    if (!agent.parseStop) return { code: 0, stderr: [] };
    const stop = agent.parseStop(input);
    const root = findRoot(stop.cwd ?? process.cwd());
    debug(root, maskSensitiveState(raw));
    return agentStop(agent, stop, { root, lang });
  }
  if (m[2] === 'prompt') {
    if (!agent.parsePrompt) return { code: 0, stderr: [] };
    const prompt = agent.parsePrompt(input);
    return agentPrompt(prompt, { root: findRoot(prompt.cwd ?? process.cwd()), lang });
  }
  if (m[2] === 'guard') {
    if (!agent.parseGuard) return { code: 0, stderr: [] };
    const guard = agent.parseGuard(input);
    return agentGuard(agent, guard, { root: findRoot(guard.cwd ?? process.cwd()), lang });
  }
  if (m[2] === 'menu') {
    if (!agent.parseMenu) return { code: 0, stderr: [] };
    const menu = agent.parseMenu(input);
    return agentMenu(menu, { root: findRoot(menu.cwd ?? process.cwd()), lang });
  }
  if (m[2] === 'pre') {
    const pre = agent.parsePre(input);
    const root = findRoot(pre.cwd ?? process.cwd());
    debug(root, maskSensitiveState(raw));
    return agentPre(agent, pre, { root, lang });
  }
  const post = agent.parsePost(input);
  const root = findRoot(post?.cwd ?? input?.cwd ?? process.cwd());
  debug(root, maskSensitiveState(raw));
  return agentPost(post, { root, lang }, m[1]);
}

const args = process.argv.slice(2);
const lang = detectLang();
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

applyCredentials();
setModelsLang(lang);
if (args[0] === '--hook' && args[1]) {
  try {
    emit(await runHook(args[1]));
  } catch (e) {
    // Fail-open: a crash in the gate must never block a commit or a tool call.
    if (process.env.CTO_DEBUG === '1') process.stderr.write(String((e as Error)?.stack ?? e) + '\n');
    process.exitCode = 0;
  }
} else if (args[0] === 'setup') {
  // An unknown flag (--help, a typo) prints usage instead of running the whole setup with defaults.
  const SETUP_FLAGS = ['--uninstall', '--refresh', '--flow', '--no-flow', '--yes', '--agents'];
  const unknown = args.slice(1).filter((a, i, all) => !SETUP_FLAGS.includes(a) && (all[i - 1] !== '--agents' || a.startsWith('-')));
  // --agents once, with at least one name cto knows and no other: a missing value, an empty list or a typo ("claud")
  // would set up no agents at all, and a second --agents would be ignored.
  const agentValues = args.flatMap((a, i) => (a === '--agents' ? [args[i + 1] ?? ''] : []));
  const names = (v: string) => v.split(',').map((s) => s.trim()).filter(Boolean);
  if (agentValues.length > 1 || agentValues.some((v) => v.startsWith('-') || !names(v).length || names(v).some((s) => !(agentNames as string[]).includes(s))))
    unknown.push(`--agents ${agentValues.join(' ')}`);
  if (unknown.length) {
    const help = args.includes('--help') || args.includes('-h'); // asked for help: usage is the answer, not an error
    writeSync(help ? 1 : 2, t(lang, 'usage') + '\n'); // sync: process.exit right after must not cut a piped write short
    process.exit(help ? 0 : 1);
  }
  const uninstall = args.includes('--uninstall');
  let chosen: AgentName[] | undefined;
  let interactive = false; // the menu lists every agent, so what is left unticked loses its cto hooks (exact mode)
  let modelsAfter: (() => string[]) | undefined;
  let writeLater = false;
  let flow = args.includes('--flow') ? true : args.includes('--no-flow') ? false : undefined;
  const root = gitRoot(process.cwd());
  const list = flag('--agents');
  if (args.includes('--refresh')) {
    // Re-write everything cto manages for the agents already wired here; choices stay as they are.
    chosen = root ? wiredAgents(root) : [];
    let setUp = true;
    // isSetUp runs git with --path-format, which git < 2.31 rejects (same case the post-update refresh skips).
    try { setUp = !root || isSetUp(root); } catch {
      console.error(t(lang, 'refresh_old_git', { version: spawnSync(gitPath(), ['--version'], { encoding: 'utf8' }).stdout?.trim() || '?' }));
      process.exit(1);
    }
    if (!setUp) { console.log(t(lang, 'refresh_none')); process.exit(0); }
  } else if (list) chosen = list.split(',').map((s) => s.trim()).filter((s): s is AgentName => (agentNames as string[]).includes(s));
  else if (!uninstall && root && process.stdin.isTTY && process.stdout.isTTY && !args.includes('--yes')) {
    // Interactive: start from what is actually set up now, so re-running setup edits instead of starting over.
    const fileKeys = loadCredentials();
    const prefs = loadPrefs();
    const wired = wiredAgents(root);
    const initial: SetupState = {
      agents: wired.length ? wired : detectAgents(),
      providers: prefs.provider_order ?? DEFAULT_ORDER.filter((p) => providers[p].enabled()),
      keys: fileKeys,
      lang: prefs.lang,
      goal: loadConfig(root).sprint_goal,
      flow: loadConfig(root).flow,
      models: modelsPrefs(prefs),
    };
    const firstRun = !wired.length && !providerOrder().length;
    const { setupUI } = await import('./setupui.js'); // clack loads only for interactive setup, never on the hook path
    const before = initial.models!;
    const changed = (m: typeof before) => Object.keys(modelsChange(before, m)).length > 0;
    // Same rule as the save: setup writes the split when the saved profile's auto-fix is on, a menu change writes it anyway.
    const plan = (st: SetupState) => planSetup(root, st.agents, st.flow ?? false, st.goal,
      { prefs: st.models ?? before, before, write: before.autoFix || changed(st.models ?? before) });
    const s = await setupUI(initial, firstRun, lang, { detected: detectAgents(), plan });
    if (!s) process.exit(0); // quit without saving: nothing was written
    try {
      saveCredentials(s.keys);
      savePrefs({ provider_order: s.providers, ...(s.lang && { lang: s.lang }) });
    } catch (e) {
      console.error(prefsSaveError(e, lang, credentialsPath())); // one clean line for a broken key file; anything else rethrows
      process.exit(1);
    }
    if (s.models && changed(s.models)) {
      if (!s.agents.includes('claude')) console.log(t(lang, 'models_not_applied'));
      else {
        modelsAfter = () => applyModelsChange(root, before, s.models!);
        writeLater = s.models.scope !== before.scope; // the old scope is not written just to be cleared
      }
    }
    chosen = s.agents;
    interactive = true;
    flow = s.flow ?? false;
  } else if (!uninstall) {
    chosen = detectAgents();
  }
  const r = setup(process.cwd(), lang, { uninstall, agents: chosen, exact: interactive, flow, models: {}, modelsWriteLater: writeLater });
  if (!r.code && modelsAfter) r.lines.push(...modelsAfter()); // a split chosen in the menu, once the setup itself went through
  const latest = r.code ? undefined : await checkUpdate();
  if (latest) r.lines.push(t(lang, 'update_available', { latest, current: currentVersion() }));
  (r.code ? process.stderr : process.stdout).write(r.lines.join('\n') + '\n');
  process.exitCode = r.code;
} else if (args[0] === 'update') {
  process.exitCode = runUpdate();
  if (!process.exitCode) {
    console.log(t(lang, 'update_done'));
    // The new version refreshes this repo's managed hooks and rules, so changes reach it without re-running setup.
    const root = gitRoot(process.cwd());
    let setUp = false;
    // isSetUp runs git with --path-format, which git < 2.31 rejects; the update already succeeded, so just skip the refresh.
    try { setUp = !!root && isSetUp(root); } catch { /* skip refresh */ }
    if (root && setUp) {
      console.log(t(lang, 'refresh_after_update'));
      spawnSync('cto setup --refresh', { stdio: 'inherit', shell: true, cwd: root });
    }
  }
} else if (args[0] === 'check') {
  const root = gitRoot(process.cwd());
  if (!root) {
    process.stderr.write(t(lang, 'setup_not_git') + '\n');
    process.exitCode = 1;
  } else {
    const { runCheck } = await import('./check.js');
    const r = await runCheck(root, lang, flag('--base'));
    console.log(r.lines.join('\n'));
    process.exitCode = r.code;
  }
} else if (args[0] === 'log' || args[0] === 'report') {
  const root = gitRoot(process.cwd());
  if (!root) {
    process.stderr.write(t(lang, 'setup_not_git') + '\n');
    process.exitCode = 1;
  } else {
    const { showLog, report } = await import('./report.js');
    const r = args[0] === 'log' ? showLog(root, lang) : report(root, lang, args[1]);
    (r.code ? process.stderr : process.stdout).write(r.lines.join('\n') + '\n');
    process.exitCode = r.code;
  }
} else if (args[0] === 'brief') {
  const root = gitRoot(process.cwd());
  if (!root) {
    process.stderr.write(t(lang, 'setup_not_git') + '\n');
    process.exitCode = 1;
  } else {
    const { brief } = await import('./brief.js');
    console.log(brief(root, Date.now(), lang).join('\n'));
  }
} else if (args[0] === 'tests') {
  const root = gitRoot(process.cwd());
  if (!root) {
    process.stderr.write(t(lang, 'setup_not_git') + '\n');
    process.exitCode = 1;
  } else {
    const { runTests } = await import('./tests.js');
    console.log((await runTests(root, lang)).join('\n'));
  }
} else if (args[0] === 'red') {
  const root = gitRoot(process.cwd());
  if (!root) {
    process.stderr.write(t(lang, 'setup_not_git') + '\n');
    process.exitCode = 1;
  } else {
    const { red } = await import('./red.js');
    // The task id is the first word that is not a flag or the value of --base.
    const id = args.slice(1).find((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--base');
    const baseEq = args.find((a) => a.startsWith('--base='));
    const base = baseEq ? baseEq.slice('--base='.length) : flag('--base');
    // A --base with no value would otherwise fall back to HEAD without a word.
    if (args.some((a) => a === '--base' || a.startsWith('--base=')) && (!base || base.startsWith('--'))) {
      console.log(t(lang, 'red_usage'));
      process.exitCode = 1;
    } else {
      const r = await red(root, id, { base, keep: args.includes('--keep'), lang });
      console.log(r.lines.join('\n'));
      process.exitCode = r.code;
    }
  }
} else if (args[0] === 'index' || args[0] === 'docs') {
  const root = gitRoot(process.cwd());
  if (!root) {
    process.stderr.write(t(lang, 'setup_not_git') + '\n');
    process.exitCode = 1;
  } else if (args[0] === 'index') {
    const { writeIndex } = await import('./flow.js');
    const r = writeIndex(root);
    console.log(r.changed ? `[cto] ${r.path} updated` : `[cto] ${r.path} is up to date`);
  } else {
    const { runDocs } = await import('./docs.js');
    console.log((await runDocs(root, lang)).join('\n'));
  }
} else if (args[0] === 'models') {
  const root = gitRoot(process.cwd());
  // These write into a project (.cto.json, or the project's settings in scope local): only inside a git repo.
  const needsProject = args[1] === 'review' || args[1] === 'scope' || ((args[1] === 'main' || args[1] === 'advisor' || args[1] === 'autofix') && modelsPrefs().scope === 'local');
  if (!root && needsProject) {
    process.stderr.write(t(lang, 'setup_not_git') + '\n');
    process.exitCode = 1;
  } else {
    const r = modelsCommand(root ?? findRoot(), args.slice(1), lang);
    (r.code ? process.stderr : process.stdout).write(r.lines.join('\n') + '\n');
    process.exitCode = r.code;
  }
} else if (args[0] === 'doctor') {
  const r = await doctor(process.cwd(), lang);
  console.log(r.lines.join('\n'));
  process.exitCode = r.code;
} else if (args[0] === 'dashboard') {
  // sign and done return a message and an exit code; the code is what the plugin reads.
  const { dashboardData, dashboardDone, dashboardSign } = await import('./dashboard.js');
  const sub = args[1];
  // Outside a repo the cwd stands in as root: sign checks the agent shell first, and both refuse what is not in the repo.
  const root = gitRoot(process.cwd()) ?? process.cwd();
  // `--json` and `--pending` take either order, and nothing else sits in those two slots.
  const json = args.includes('--json') && args.slice(1, 3).every((a) => a === '--json' || a === '--pending');
  if (json) {
    console.log(JSON.stringify(dashboardData(process.cwd(), { pending: args.includes('--pending') })));
  } else if ((sub === 'sign' || sub === 'done') && args.length === 4) {
    const r = sub === 'sign' ? dashboardSign(root, args[2], args[3]) : dashboardDone(root, args[2], args[3]);
    (r.code ? process.stderr : process.stdout).write(r.message + '\n');
    process.exitCode = r.code;
  } else {
    process.stderr.write('usage: cto dashboard --json [--pending] | cto dashboard sign <path> <hash> | cto dashboard done <id> <where>\n');
    process.exitCode = 1;
  }
} else if (args[0] === 'shots-dir') {
  const root = gitRoot(process.cwd());
  if (!root) {
    process.stderr.write(t(lang, 'setup_not_git') + '\n');
    process.exitCode = 1;
  } else {
    const { shotsDir } = await import('./dashboard.js');
    console.log(shotsDir(root));
  }
} else if (args[0] === '--version' || args[0] === '-v') {
  console.log(currentVersion());
} else {
  const asked = !args.length || args[0] === '--help' || args[0] === '-h';
  (asked ? process.stdout : process.stderr).write(t(lang, 'usage') + '\n');
  process.exitCode = asked ? 0 : 1;
}
