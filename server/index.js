#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createConnection, TextDocuments, ProposedFeatures, TextDocumentSyncKind, MarkupKind, CodeActionKind, Command, TextDocumentEdit, CreateFile, ResourceOperationKind, ShowMessageNotification, MessageType } from 'vscode-languageserver/node.js';
import { TextDocument } from 'vscode-languageserver-textdocument';
import {
  flattenLocale,
  buildHoverMarkdown,
  getDiagnostics,
  getRawTextDiagnostics,
  getLocaleParamDiagnostics,
  getLocaleDuplicateDiagnostics,
  getParamCodeActions,
  insertNestedJsonKey,
  upsertNestedJsonKey,
  getCompletions,
  getCompletionContext,
  keyAtPosition,
  parseTsLocaleModule,
  collectLocaleKeyTargets,
  localeKeyAtPosition,
  findCodeKeyRanges,
  getInlayHints,
  normalizeI18nLensConfig,
  mergeI18nLensConfig,
  resolveConfigPath,
  resolveZedSettingsPath,
  detectWorkspaceZedSettingsTaint,
  CONFIG_RELATIVE_PATH,
  ZED_SETTINGS_RELATIVE_PATH,
  didWatchedFileChange,
  collectLocaleWatchPaths,
  resolveProjectContext,
  getExtractCodeActions,
  resolvePreferredLocale,
  getInlineCodeActions,
} from './core.js';
import { translateBatch, sanitizeErrorMessage } from './translate.js';

const COMMAND_TRANSLATE_MISSING = 'i18n-lens.translateMissing';
const COMMAND_EXTRACT_AND_TRANSLATE = 'i18n-lens.extractAndTranslate';

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);
let workspaceRoot = process.cwd();
let workspaceRoots = [workspaceRoot];
let zedSettingsConfig = {};
let config = normalizeI18nLensConfig();
let watchedConfigPath;
const watchedZedSettingsPaths = new Set();
const watchedLocalePaths = new Set();
let reloadTimer;
let configMtimeMs;
let zedSettingsMtimeSignature = '';
let lastLoggedConfigWarnings = '';
let localeCacheByContext = new Map();
const inFlightCommands = new Set();
// Whether the client can apply WorkspaceEdit.documentChanges / CreateFile.
// Without documentChanges there is no versioned-edit support, so multi-file
// quick fixes are not offered at all rather than applied unsafely.
let clientSupportsDocumentChanges = false;
let clientSupportsCreateFile = false;
let clientSupportsApplyEdit = false;
let clientSupportsWorkDoneProgress = false;
const configWatchIntervalMs = 1000;
const localeWatchIntervalMs = 1000;
const reloadDebounceMs = 100;

connection.onInitialize((params) => {
  const folderRoots = (params.workspaceFolders || [])
    .map((folder) => { try { return fileURLToPath(folder.uri); } catch { return undefined; } })
    .filter(Boolean);
  workspaceRoot = folderRoots[0] || (params.rootUri ? fileURLToPath(params.rootUri) : process.cwd());
  workspaceRoots = [...new Set([workspaceRoot, ...folderRoots].map((dir) => path.resolve(dir)))];
  zedSettingsConfig = normalizeIncomingSettings(params.initializationOptions);
  const editCaps = params.capabilities?.workspace?.workspaceEdit;
  clientSupportsDocumentChanges = editCaps?.documentChanges === true;
  clientSupportsCreateFile = clientSupportsDocumentChanges
    && Array.isArray(editCaps?.resourceOperations)
    && editCaps.resourceOperations.includes(ResourceOperationKind.Create);
  // Gate command-based translations on workspace.applyEdit (boolean in LSP 3.17),
  // never on workspace.executeCommand (which is an object capability).
  clientSupportsApplyEdit = params.capabilities?.workspace?.applyEdit === true && clientSupportsDocumentChanges;
  clientSupportsWorkDoneProgress = params.capabilities?.window?.workDoneProgress === true;
  loadConfig();
  watchConfigFile();
  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      hoverProvider: true,
      completionProvider: { triggerCharacters: ['.', '"', "'", '`'] },
      definitionProvider: true,
      referencesProvider: true,
      inlayHintProvider: true,
      codeActionProvider: true,
      executeCommandProvider: {
        commands: [COMMAND_TRANSLATE_MISSING, COMMAND_EXTRACT_AND_TRANSLATE],
      },
    },
  };
});

connection.onInitialized(() => {
  // After (re)start the editor does not always re-request inlay hints for
  // already-open documents, so features only appeared after the first edit.
  // Proactively reload config/locales and ask the editor to refresh.
  scheduleProjectReload();
});

documents.onDidOpen((event) => {
  if (isLocaleDocument(event.document)) {
    // An open (possibly dirty) locale document overrides the disk copy, so a
    // previously cached load is stale the moment the file opens.
    invalidateLocaleCaches();
  }
  validate(event.document);
  // A freshly started server may receive the inlay-hint request before the
  // locale cache is ready; prompt the editor to re-request once it is.
  refreshInlayHints();
});

documents.onDidChangeContent((event) => {
  if (isLocaleDocument(event.document)) {
    // Open locale text feeds the cache, so it must be dropped now — the very
    // next request must already see this snapshot, not a debounced reload.
    invalidateLocaleCaches();
    refreshOpenDocuments();
    refreshInlayHints();
    return;
  }
  validate(event.document);
});

// An open locale document overrides the disk copy. Closing it reverts to
// disk, which is also a content change for every feature.
documents.onDidClose((event) => {
  if (!isLocaleDocument(event.document)) return;
  invalidateLocaleCaches();
  refreshOpenDocuments();
  refreshInlayHints();
});

documents.onDidSave(() => scheduleProjectReload());

connection.onDidChangeConfiguration((params) => {
  zedSettingsConfig = normalizeIncomingSettings(params.settings);
  scheduleProjectReload();
});

connection.onHover((params) => {
  if (isLocaleFileUri(params.textDocument.uri)) return null;
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  const context = getProjectContext(params.textDocument.uri);
  const item = keyAtPosition(doc.getText(), params.position, extractOptionsFor(context, doc));
  if (!item) return null;
  const { locales } = loadLocalesForContext(context);
  return {
    contents: { kind: MarkupKind.Markdown, value: buildHoverMarkdown(item.key, locales) },
    range: item.range,
  };
});

connection.onCompletion((params) => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc || !isSourceDocument(doc) || isLocaleFileUri(doc.uri)) return [];
  const context = getProjectContext(params.textDocument.uri);
  const ctx = getCompletionContext(doc.getText(), params.position, extractOptionsFor(context, doc));
  if (!ctx) return [];
  const { locales } = loadLocalesForContext(context);
  return getCompletions(ctx.prefix, locales, context.config.defaultLocale, ctx.replaceRange, ctx);
});

connection.languages.inlayHint.on((params) => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc || !isSourceDocument(doc) || isLocaleFileUri(doc.uri)) return [];
  const context = getProjectContext(params.textDocument.uri);
  const { locales } = loadLocalesForContext(context);
  return getInlayHints(doc.getText(), params.range, locales, context.config.defaultLocale, context.config.inlayHints, extractOptionsFor(context, doc));
});

connection.onDefinition((params) => {
  if (isLocaleFileUri(params.textDocument.uri)) return null;
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  const context = getProjectContext(params.textDocument.uri);
  const item = keyAtPosition(doc.getText(), params.position, extractOptionsFor(context, doc));
  if (!item) return null;
  const { locales, localeTexts } = loadLocalesForContext(context);
  const locations = collectLocaleKeyTargets(locales, item.key, localeTexts, context.config.defaultLocale)
    .map(({ filePath, range }) => ({ uri: pathToFileURL(filePath).toString(), range }));
  return locations.length ? locations : null;
});

connection.onReferences((params) => {
  const uri = params.textDocument.uri;
  const context = getProjectContext(uri);
  const key = resolveKeyAtPosition(uri, params.position, context);
  if (!key) return null;

  const locations = collectCodeReferences(context, key);
  if (params.context?.includeDeclaration) {
    const { locales, localeTexts } = loadLocalesForContext(context);
    for (const { filePath, range } of collectLocaleKeyTargets(locales, key, localeTexts, context.config.defaultLocale)) {
      locations.push({ uri: pathToFileURL(filePath).toString(), range });
    }
  }
  return locations.length ? locations : null;
});

connection.onCodeAction((params) => {
  const doc = documents.get(params.textDocument.uri);
  const diagnostics = params.context.diagnostics || [];
  const context = getProjectContext(params.textDocument.uri);
  const actions = [];
  if (clientSupportsDocumentChanges && doc && isSourceDocument(doc) && !isLocaleFileUri(doc.uri)) {
    for (const action of getParamCodeActions(doc.getText(), diagnostics, extractOptionsFor(context, doc))) {
      actions.push({
        title: action.title,
        kind: CodeActionKind.QuickFix,
        diagnostics: [action.diagnostic],
        edit: { documentChanges: [TextDocumentEdit.create({ uri: doc.uri, version: doc.version }, [action.edit])] },
      });
    }
  }
  actions.push(...getCreateKeyActions(diagnostics, context));
  if (clientSupportsApplyEdit && doc && context.config.translation?.enabled) {
    try { actions.push(...getTranslateMissingActions(doc, params, diagnostics, context)); }
    catch (error) { connection.console.error(`Translate action failed for ${doc.uri}: ${error.message}`); }
  }
  if (clientSupportsDocumentChanges && doc && !isLocaleFileUri(doc.uri)) {
    // A refactor failure must not discard existing quick fixes or its sibling action.
    try { actions.push(...getExtractActions(doc, params, diagnostics, context)); }
    catch (error) { connection.console.error(`Extract failed for ${doc.uri}: ${error.message}`); }
    try { actions.push(...getInlineActions(doc, params, context)); }
    catch (error) { connection.console.error(`Inline failed for ${doc.uri}: ${error.message}`); }
  }
  return actions;
});

connection.onExecuteCommand(async (params) => {
  const command = params?.command;
  const args = params?.arguments?.[0];
  if (command !== COMMAND_TRANSLATE_MISSING && command !== COMMAND_EXTRACT_AND_TRANSLATE) return;
  if (!args || typeof args !== 'object') return;
  let context;
  try {
    context = args.uri ? getProjectContext(args.uri) : { root: workspaceRoot };
  } catch {
    return;
  }
  const locks = [`key:${context.root}\0${args.key || ''}`];
  if (command === COMMAND_EXTRACT_AND_TRANSLATE && args.uri) {
    locks.push(`extract:${args.uri}`);
  }
  if (locks.some((lock) => inFlightCommands.has(lock))) {
    showWarning(`Auto-translation for "${args.key || ''}" is already in progress.`);
    return;
  }
  for (const lock of locks) inFlightCommands.add(lock);
  try {
    if (command === COMMAND_TRANSLATE_MISSING) {
      await executeTranslateMissing(args);
    } else if (command === COMMAND_EXTRACT_AND_TRANSLATE) {
      await executeExtractAndTranslate(args);
    }
  } catch (error) {
    const safe = sanitizeErrorMessage(error?.message || error);
    showError(`Auto-translation failed: ${safe}`);
  } finally {
    for (const lock of locks) inFlightCommands.delete(lock);
  }
});

function getCreateKeyActions(diagnostics, context) {
  if (!clientSupportsDocumentChanges) return [];
  const { locales, localeTexts } = loadLocalesForContext(context);
  const actions = [];
  for (const diagnostic of diagnostics) {
    const key = diagnostic.data?.key;
    const missingLocales = diagnostic.data?.missingLocales;
    if (!key || !Array.isArray(missingLocales) || missingLocales.length === 0) continue;

    const missing = missingLocales.filter((name) => locales[name] && !Object.hasOwn(locales[name].flat, key));
    const plans = missing.map((name) => planKeyInsertion(key, locales[name], locales, localeTexts));
    // Do not offer a partial repair of a multi-locale diagnostic.
    if (!plans.length || plans.some((plan) => !plan || (plan.create && !clientSupportsCreateFile))) continue;
    const documentChanges = [];
    for (const plan of plans) {
      // If a file appeared after this action was computed, fail rather than
      // inserting into unrelated content at a stale offset.
      if (plan.create) documentChanges.push(CreateFile.create(plan.uri));
      documentChanges.push(TextDocumentEdit.create({ uri: plan.uri, version: plan.version }, [minimalTextEdit(plan.text, plan.newText)]));
    }
    actions.push({
      title: `Create i18n key "${key}" in ${plans.length} locale file(s)`,
      kind: CodeActionKind.QuickFix,
      diagnostics: [diagnostic],
      edit: { documentChanges },
    });
  }
  return actions;
}

function formatLocaleTargetLabel(names) {
  return names.length <= 4 ? names.join(', ') : `${names.length} locale(s)`;
}

function findLocaleName(locales, targetLocale) {
  for (const [name, locale] of Object.entries(locales || {})) {
    if (locale === targetLocale) return name;
  }
  return undefined;
}

function getOrderedLocaleNames(locales, defaultLocale) {
  const names = Object.keys(locales || {}).sort();
  const preferred = resolvePreferredLocale(locales, defaultLocale);
  const preferredName = findLocaleName(locales, preferred);
  if (!preferredName) return names;
  return [preferredName, ...names.filter((name) => name !== preferredName)];
}

function resolveTranslationSource(key, locales, defaultLocale) {
  for (const name of getOrderedLocaleNames(locales, defaultLocale)) {
    const val = locales[name]?.flat?.[key];
    if (typeof val === 'string' && val.trim()) {
      return { localeName: name, text: val };
    }
  }
  return undefined;
}

function planKeyUpsert(key, locale, locales, localeTexts, value) {
  if (!locale) return { plan: undefined, reason: 'locale not found' };
  if (Object.hasOwn(locale.flat, key)) {
    if (locale.flat[key] !== '') return { plan: undefined, reason: 'already translated' };
    if (locale.overlappingKeys?.has(key)) {
      return { plan: undefined, reason: 'ambiguous overlapping locale files' };
    }
    if ((locale.directories?.length || 0) > 1 || (locale.directories?.length && locale.topLevelFiles?.length)) {
      return { plan: undefined, reason: 'ambiguous locale directory layout' };
    }
    const filePath = locale.keyFiles?.[key];
    if (!filePath) return { plan: undefined, reason: 'target file unknown' };
    if (!/\.json$/i.test(filePath)) return { plan: undefined, reason: 'non-JSON locale file' };
    const prefix = locale.filePrefixes?.[filePath] ?? '';
    const lookupKey = prefix
      ? (key.startsWith(prefix + '.') ? key.slice(prefix.length + 1) : undefined)
      : key;
    if (!lookupKey) return { plan: undefined, reason: 'unsupported namespace mapping' };
    const text = openDocumentText(filePath) ?? readFileSafe(filePath);
    if (text === undefined) return { plan: undefined, reason: 'cannot read locale file' };
    const newText = upsertNestedJsonKey(text, lookupKey, value, { overwriteEmptyString: true });
    if (newText === undefined) return { plan: undefined, reason: 'duplicate key on target path or unsupported JSON structure' };
    return { plan: toEditPlan(filePath, text, newText, false) };
  }
  const hasJsonFile = (locale.files || []).some((file) => /\.json$/i.test(file));
  const plan = planKeyInsertion(key, locale, locales, localeTexts, value);
  if (!plan) {
    return {
      plan: undefined,
      reason: hasJsonFile ? 'duplicate key on target path or ambiguous layout' : 'non-JSON locale file',
    };
  }
  if (plan.create && !clientSupportsCreateFile) {
    return { plan: undefined, reason: 'editor does not support creating locale files' };
  }
  return { plan };
}

function classifyTranslateTargets(key, locales, localeTexts, defaultLocale) {
  const source = resolveTranslationSource(key, locales, defaultLocale);
  if (!source) return { source: undefined, writable: [], skipped: [] };
  const writable = [];
  const skipped = [];
  for (const name of Object.keys(locales).sort()) {
    if (name === source.localeName) continue;
    const locale = locales[name];
    if (Object.hasOwn(locale.flat, key) && locale.flat[key] !== '') continue;
    const dryRun = planKeyUpsert(key, locale, locales, localeTexts, 'x');
    if (dryRun.plan) writable.push(name);
    else skipped.push({ locale: name, reason: dryRun.reason || 'unwritable locale target' });
  }
  return { source, writable, skipped };
}

function getTranslateMissingActions(doc, params, diagnostics, context) {
  if (!clientSupportsApplyEdit || !context.config.translation?.enabled) return [];
  const key = resolveKeyAtPosition(doc.uri, params.range.start, context, { allowLineFallback: true });
  if (!key) return [];
  const { locales, localeTexts } = loadLocalesForContext(context);
  const { source, writable } = classifyTranslateTargets(key, locales, localeTexts, context.config.defaultLocale);
  if (!source || writable.length === 0) return [];
  const title = `Auto-translate "${key}" to ${formatLocaleTargetLabel(writable)}`;
  const matchingDiag = (diagnostics || []).find((diag) => diag?.data?.key === key && Array.isArray(diag.data?.missingLocales));
  const action = {
    title,
    kind: CodeActionKind.QuickFix,
    command: Command.create(title, COMMAND_TRANSLATE_MISSING, { uri: doc.uri, key }),
  };
  if (matchingDiag) action.diagnostics = [matchingDiag];
  return [action];
}

function showWarning(message) {
  connection.sendNotification(ShowMessageNotification.type, { type: MessageType.Warning, message }).catch(() => {});
  connection.console.warn(message);
}

function showError(message) {
  connection.sendNotification(ShowMessageNotification.type, { type: MessageType.Error, message }).catch(() => {});
  connection.console.error(message);
}

async function beginProgress(title, message) {
  if (!clientSupportsWorkDoneProgress) return undefined;
  try {
    const progress = await connection.window.createWorkDoneProgress();
    progress.begin(title, undefined, message, false);
    return progress;
  } catch {
    return undefined;
  }
}

function refreshAfterApplyEdit() {
  invalidateLocaleCaches();
  watchLocalePaths();
  refreshOpenDocuments();
  refreshInlayHints();
  scheduleProjectReload();
}

function formatSkippedSummary(skipped) {
  return skipped.map((item) => `${item.locale} (${item.reason})`).join(', ');
}

async function executeTranslateMissing(args) {
  const { uri, key } = args;
  if (typeof uri !== 'string' || typeof key !== 'string' || !key.trim()) return;
  if (!clientSupportsApplyEdit) return;
  loadConfigIfChanged();
  const context = getProjectContext(uri);
  if (!context.config.translation?.enabled) {
    showWarning('Auto-translation is disabled in settings.');
    return;
  }

  invalidateLocaleCaches();
  const initial = loadLocalesForContext(context);
  const preCheck = classifyTranslateTargets(key, initial.locales, initial.localeTexts, context.config.defaultLocale);
  if (!preCheck.source) {
    showWarning(`No non-empty source translation found for "${key}".`);
    return;
  }
  if (preCheck.writable.length === 0) {
    if (preCheck.skipped.length > 0) {
      showWarning(`Cannot auto-translate "${key}": ${formatSkippedSummary(preCheck.skipped)}.`);
    } else {
      showWarning(`All locales already have translations for "${key}".`);
    }
    return;
  }

  const progress = await beginProgress(
    `Auto-translating "${key}"`,
    `${preCheck.source.localeName} -> ${formatLocaleTargetLabel(preCheck.writable)}`,
  );
  let result;
  try {
    result = await translateBatch({
      text: preCheck.source.text,
      key,
      sourceLocale: preCheck.source.localeName,
      targetLocales: preCheck.writable,
      config: context.config.translation,
    });
  } finally {
    progress?.done();
  }

  // Recompute edits against the latest buffers and document versions after network I/O.
  loadConfigIfChanged();
  const latestContext = getProjectContext(uri);
  if (!latestContext.config.translation?.enabled) {
    showWarning('Auto-translation was disabled while translating; no files were modified.');
    return;
  }
  invalidateLocaleCaches();
  const latest = loadLocalesForContext(latestContext);

  // Abort safely if the source translation changed while the request was in flight.
  if (latest.locales[preCheck.source.localeName]?.flat?.[key] !== preCheck.source.text) {
    showWarning(`Source translation for "${key}" changed while translating; no files were modified.`);
    return;
  }

  const skipped = [...preCheck.skipped, ...(result.skipped || [])];
  const plansToApply = [];
  const appliedLocales = [];
  const seenUris = new Set();

  for (const [localeName, translatedValue] of Object.entries(result.translations || {})) {
    const locale = latest.locales[localeName];
    if (!locale) {
      skipped.push({ locale: localeName, reason: 'locale removed during translation' });
      continue;
    }
    if (Object.hasOwn(locale.flat, key) && locale.flat[key] !== '') {
      skipped.push({ locale: localeName, reason: 'already filled while translating' });
      continue;
    }
    const planned = planKeyUpsert(key, locale, latest.locales, latest.localeTexts, translatedValue);
    if (!planned.plan) {
      skipped.push({ locale: localeName, reason: planned.reason || 'locale changed during translation' });
      continue;
    }
    if (seenUris.has(planned.plan.uri)) {
      skipped.push({ locale: localeName, reason: 'conflicting target file' });
      continue;
    }
    seenUris.add(planned.plan.uri);
    plansToApply.push(planned.plan);
    appliedLocales.push(localeName);
  }

  if (plansToApply.length === 0) {
    if (result.error) {
      showError(sanitizeErrorMessage(result.error));
    } else if (skipped.length > 0) {
      showWarning(`No translations applied for "${key}": ${formatSkippedSummary(skipped)}.`);
    }
    return;
  }

  const documentChanges = [];
  for (const plan of plansToApply) {
    if (plan.create) documentChanges.push(CreateFile.create(plan.uri));
    documentChanges.push(TextDocumentEdit.create({ uri: plan.uri, version: plan.version }, [minimalTextEdit(plan.text, plan.newText)]));
  }

  let applyResult;
  try {
    applyResult = await connection.workspace.applyEdit({
      label: `Auto-translate "${key}"`,
      edit: { documentChanges },
    });
  } catch (error) {
    showError(`Failed to apply translations for "${key}": ${sanitizeErrorMessage(error?.message || error)}`);
    return;
  }

  if (!applyResult?.applied) {
    const reason = applyResult?.failureReason ? `: ${sanitizeErrorMessage(applyResult.failureReason)}` : '';
    showError(`Failed to apply translations for "${key}"${reason}`);
    return;
  }

  refreshAfterApplyEdit();

  if (skipped.length > 0 || result.error) {
    const parts = [`Translated "${key}" into ${appliedLocales.join(', ')}`];
    if (skipped.length > 0) parts.push(`skipped: ${formatSkippedSummary(skipped)}`);
    if (result.error) parts.push(`error: ${sanitizeErrorMessage(result.error)}`);
    showWarning(parts.join('; '));
  }
}

async function executeExtractAndTranslate(args) {
  const { uri, sourceVersion, key, value, edit, sourceLocaleName } = args;
  if (typeof uri !== 'string' || typeof key !== 'string' || !key.trim() || typeof value !== 'string' || !edit || typeof sourceVersion !== 'number') return;
  if (!clientSupportsApplyEdit) return;
  loadConfigIfChanged();
  const context = getProjectContext(uri);
  if (!context.config.translation?.enabled) {
    showWarning('Auto-translation is disabled in settings.');
    return;
  }

  const initialDoc = documents.get(uri);
  if (!initialDoc || initialDoc.version !== sourceVersion) {
    showWarning(`Source file changed before extracting "${key}"; please re-run the action.`);
    return;
  }

  invalidateLocaleCaches();
  const initial = loadLocalesForContext(context);
  const defaultLocale = (sourceLocaleName && initial.locales[sourceLocaleName])
    || resolvePreferredLocale(initial.locales, context.config.defaultLocale);
  const defaultLocaleName = findLocaleName(initial.locales, defaultLocale);
  if (!defaultLocale || !defaultLocaleName) {
    showWarning('No default locale found for extraction.');
    return;
  }
  const initialDefaultPlan = planKeyInsertion(key, defaultLocale, initial.locales, initial.localeTexts, value);
  if (!initialDefaultPlan || (initialDefaultPlan.create && !clientSupportsCreateFile)) {
    showWarning(`Cannot write extracted key "${key}" into default locale "${defaultLocaleName}".`);
    return;
  }

  const targetLocales = [];
  const preSkipped = [];
  for (const name of Object.keys(initial.locales).sort()) {
    if (name === defaultLocaleName) continue;
    const loc = initial.locales[name];
    if (Object.hasOwn(loc.flat, key) && loc.flat[key] !== '') {
      preSkipped.push({ locale: name, reason: 'key already exists' });
      continue;
    }
    const dryRun = planKeyUpsert(key, loc, initial.locales, initial.localeTexts, 'x');
    if (dryRun.plan) targetLocales.push(name);
    else preSkipped.push({ locale: name, reason: dryRun.reason || 'unwritable locale target' });
  }

  if (targetLocales.length === 0) {
    showWarning(`No writable target locales available to translate "${key}".`);
    return;
  }

  const progress = await beginProgress(
    `Extracting & translating "${key}"`,
    `${defaultLocaleName} -> ${formatLocaleTargetLabel(targetLocales)}`,
  );
  let result;
  try {
    result = await translateBatch({
      text: value,
      key,
      sourceLocale: defaultLocaleName,
      targetLocales,
      config: context.config.translation,
    });
  } finally {
    progress?.done();
  }

  const translatedEntries = Object.entries(result.translations || {});
  if (translatedEntries.length === 0) {
    if (result.error) {
      showError(sanitizeErrorMessage(result.error));
    } else {
      const skipped = [...preSkipped, ...(result.skipped || [])];
      showWarning(`Extraction cancelled for "${key}": no translations succeeded (${formatSkippedSummary(skipped)}).`);
    }
    return;
  }

  // Re-verify source document version and recompute all JSON edits post-fetch.
  loadConfigIfChanged();
  const latestContext = getProjectContext(uri);
  if (!latestContext.config.translation?.enabled) {
    showWarning('Auto-translation was disabled while translating; extraction was cancelled.');
    return;
  }
  const latestDoc = documents.get(uri);
  if (!latestDoc || latestDoc.version !== sourceVersion) {
    showWarning(`Source file changed while translating "${key}"; extraction was cancelled safely.`);
    return;
  }

  invalidateLocaleCaches();
  const latest = loadLocalesForContext(latestContext);
  const latestDefault = latest.locales[defaultLocaleName];
  const defaultPlan = planKeyInsertion(key, latestDefault, latest.locales, latest.localeTexts, value);
  if (!defaultPlan || (defaultPlan.create && !clientSupportsCreateFile)) {
    showWarning(`Default locale "${defaultLocaleName}" changed while translating "${key}"; extraction was cancelled.`);
    return;
  }

  const skipped = [...preSkipped, ...(result.skipped || [])];
  const plansToApply = [defaultPlan];
  const appliedLocales = [defaultLocaleName];
  const seenUris = new Set([defaultPlan.uri]);

  for (const [localeName, translatedValue] of translatedEntries) {
    const locale = latest.locales[localeName];
    if (!locale) {
      skipped.push({ locale: localeName, reason: 'locale removed during translation' });
      continue;
    }
    if (Object.hasOwn(locale.flat, key) && locale.flat[key] !== '') {
      skipped.push({ locale: localeName, reason: 'already filled while translating' });
      continue;
    }
    const planned = planKeyUpsert(key, locale, latest.locales, latest.localeTexts, translatedValue);
    if (!planned.plan) {
      skipped.push({ locale: localeName, reason: planned.reason || 'locale changed during translation' });
      continue;
    }
    if (seenUris.has(planned.plan.uri)) {
      skipped.push({ locale: localeName, reason: 'conflicting target file' });
      continue;
    }
    seenUris.add(planned.plan.uri);
    plansToApply.push(planned.plan);
    appliedLocales.push(localeName);
  }

  const documentChanges = [];
  for (const plan of plansToApply) {
    if (plan.create) documentChanges.push(CreateFile.create(plan.uri));
    documentChanges.push(TextDocumentEdit.create({ uri: plan.uri, version: plan.version }, [minimalTextEdit(plan.text, plan.newText)]));
  }
  documentChanges.push(TextDocumentEdit.create({ uri: latestDoc.uri, version: latestDoc.version }, [edit]));

  let applyResult;
  try {
    applyResult = await connection.workspace.applyEdit({
      label: `Extract & auto-translate "${key}"`,
      edit: { documentChanges },
    });
  } catch (error) {
    showError(`Failed to apply extracted translations for "${key}": ${sanitizeErrorMessage(error?.message || error)}`);
    return;
  }

  if (!applyResult?.applied) {
    const reason = applyResult?.failureReason ? `: ${sanitizeErrorMessage(applyResult.failureReason)}` : '';
    showError(`Failed to apply extracted translations for "${key}"${reason}`);
    return;
  }

  refreshAfterApplyEdit();

  if (skipped.length > 0 || result.error) {
    const parts = [`Extracted "${key}" into ${appliedLocales.join(', ')}`];
    if (skipped.length > 0) parts.push(`skipped: ${formatSkippedSummary(skipped)}`);
    if (result.error) parts.push(`error: ${sanitizeErrorMessage(result.error)}`);
    showWarning(parts.join('; '));
  }
}

function templateLanguageOf(doc) {
  if (/\.vue$/i.test(doc.uri) || doc.languageId === 'vue') return 'vue';
  return /\.html?$/i.test(doc.uri) || doc.languageId === 'html' ? 'html' : undefined;
}

// Parser dialect for Inline in non-template documents; the extension wins over languageId.
function sourceLanguageOf(doc) {
  if (isSvelteDocument(doc)) return undefined;
  if (/\.tsx$/i.test(doc.uri)) return 'typescriptreact';
  if (/\.[cm]?ts$/i.test(doc.uri)) return 'typescript';
  if (/\.[cm]?jsx?$/i.test(doc.uri)) return 'javascript';
  if (doc.languageId === 'typescriptreact' || doc.languageId === 'tsx') return 'typescriptreact';
  if (doc.languageId === 'typescript') return 'typescript';
  if (doc.languageId === 'javascript' || doc.languageId === 'javascriptreact' || doc.languageId === 'jsx') return 'javascript';
  return undefined;
}

function getExtractActions(doc, params, diagnostics, context = getProjectContext(doc.uri)) {
  const language = templateLanguageOf(doc);
  if (!language) return [];
  const { locales, localeTexts } = loadLocalesForContext(context);
  const locale = resolvePreferredLocale(locales, context.config.defaultLocale);
  if (!locale) return [];
  const defaultLocaleName = findLocaleName(locales, locale);
  const baseOptions = extractOptionsFor(context, doc);
  const offlineActions = getExtractCodeActions(doc.getText(), language, fileURLToPath(doc.uri), params.range, diagnostics, locale.flat, baseOptions).flatMap((action) => {
    const plan = planKeyInsertion(action.key, locale, locales, localeTexts, action.value);
    if (!plan || (plan.create && !clientSupportsCreateFile)) return [];
    const documentChanges = [];
    if (plan.create) documentChanges.push(CreateFile.create(plan.uri));
    documentChanges.push(TextDocumentEdit.create({ uri: plan.uri, version: plan.version }, [minimalTextEdit(plan.text, plan.newText)]));
    documentChanges.push(TextDocumentEdit.create({ uri: doc.uri, version: doc.version }, [action.edit]));
    return [{ title: action.title, kind: CodeActionKind.QuickFix, diagnostics: [action.diagnostic], edit: { documentChanges } }];
  });

  if (!clientSupportsApplyEdit || !context.config.translation?.enabled || !defaultLocaleName) {
    return offlineActions;
  }

  const allLocalesFlat = {};
  for (const loc of Object.values(locales)) Object.assign(allLocalesFlat, loc.flat);
  const translateActions = getExtractCodeActions(
    doc.getText(),
    language,
    fileURLToPath(doc.uri),
    params.range,
    diagnostics,
    locale.flat,
    { ...baseOptions, allLocalesFlat },
  ).flatMap((action) => {
    const defaultPlan = planKeyInsertion(action.key, locale, locales, localeTexts, action.value);
    if (!defaultPlan || (defaultPlan.create && !clientSupportsCreateFile)) return [];
    const writableTargets = [];
    for (const name of Object.keys(locales).sort()) {
      if (name === defaultLocaleName) continue;
      if (planKeyUpsert(action.key, locales[name], locales, localeTexts, 'x').plan) {
        writableTargets.push(name);
      }
    }
    if (writableTargets.length === 0) return [];
    const title = `Extract to i18n key "${action.key}" & auto-translate (${formatLocaleTargetLabel(writableTargets)})`;
    return [{
      title,
      kind: CodeActionKind.QuickFix,
      diagnostics: [action.diagnostic],
      command: Command.create(title, COMMAND_EXTRACT_AND_TRANSLATE, {
        uri: doc.uri,
        sourceVersion: doc.version,
        key: action.key,
        value: action.value,
        edit: action.edit,
        sourceLocaleName: defaultLocaleName,
      }),
    }];
  });

  return [...offlineActions, ...translateActions];
}

function getInlineActions(doc, params, context = getProjectContext(doc.uri)) {
  if (isSvelteDocument(doc)) return [];
  const language = templateLanguageOf(doc) || sourceLanguageOf(doc);
  if (!language) return [];
  const { locales } = loadLocalesForContext(context);
  return getInlineCodeActions(doc.getText(), language, params.range, locales, extractOptionsFor(context, doc)).map((action) => ({
    title: action.title,
    kind: CodeActionKind.RefactorInline,
    edit: { documentChanges: [TextDocumentEdit.create({ uri: doc.uri, version: doc.version }, [action.edit])] },
  }));
}

// Namespace routing follows loaded file stems. Index-owned prefixes and
// overlapping layouts are not guessed; ambiguous targets disable the action.
function planKeyInsertion(key, locale, locales, localeTexts, value = '') {
  if (!locale) return undefined;
  if (!locale.directories?.length) {
    const files = locale.files || [];
    return files.length === 1 && /\.json$/i.test(files[0])
      ? insertInto(files[0], key, value) : undefined;
  }
  if (locale.directories.length !== 1 || locale.topLevelFiles?.length) return undefined;
  const directory = locale.directories[0];
  const targets = filesByPrefix(locale);
  const namespaceFiles = [...targets.keys()].filter((prefix) => prefix && key.startsWith(prefix + '.'));
  if (namespaceFiles.length > 1 || targets.has(key)) return undefined;
  const indexFiles = targets.get('') || [];
  const indexFile = indexFiles.length === 1 && /\.json$/i.test(indexFiles[0]) ? indexFiles[0] : undefined;
  let indexOwnsPrefix = false;
  if (indexFiles.length) {
    if (!indexFile) return undefined;
    try {
      const text = localeTexts[indexFile];
      const prefix = key.split('.')[0];
      // A whitespace-only index owns nothing; treat it like an empty object.
      indexOwnsPrefix = Object.keys(JSON.parse(text.trim() ? text : '{}'))
        .some((existing) => existing === prefix || existing.startsWith(prefix + '.'));
    } catch { return undefined; }
  }
  if (namespaceFiles.length) {
    if (indexOwnsPrefix) return undefined;
    const stem = namespaceFiles[0];
    const files = targets.get(stem);
    return files.length === 1 && /\.json$/i.test(files[0])
      ? insertInto(files[0], key.slice(stem.length + 1), value) : undefined;
  }
  if (indexOwnsPrefix) return insertInto(indexFile, key, value);

  const siblingStems = new Map();
  for (const sibling of Object.values(locales)) {
    if (sibling === locale || sibling.directories?.length !== 1 || sibling.topLevelFiles?.length) continue;
    for (const [stem, files] of filesByPrefix(sibling)) {
      if (!stem || !key.startsWith(stem + '.')) continue;
      siblingStems.set(stem, (siblingStems.get(stem) || []).concat(files.map((file) => ({
        file,
        relativePath: path.relative(sibling.directories[0], file),
      }))));
    }
  }
  if (siblingStems.size > 1) return undefined;
  if (siblingStems.size === 1) {
    const [stem, targets] = siblingStems.entries().next().value;
    if (targets.some(({ file }) => !/\.json$/i.test(file))) return undefined;
    const relativePaths = new Set(targets.map(({ relativePath }) => relativePath));
    if (relativePaths.size !== 1) return undefined;
    const targetPath = path.join(directory, [...relativePaths][0]);
    return fs.existsSync(path.dirname(targetPath))
      ? insertOrCreate(targetPath, key.slice(stem.length + 1), value) : undefined;
  }
  return indexFile ? insertInto(indexFile, key, value) : undefined;
}

function filesByPrefix(locale) {
  const prefixes = new Map();
  for (const file of locale.files || []) {
    const prefix = locale.filePrefixes[file];
    if (!prefixes.has(prefix)) prefixes.set(prefix, []);
    prefixes.get(prefix).push(file);
  }
  return prefixes;
}

function insertInto(filePath, lookupKey, value = '') {
  if (!lookupKey) return undefined;
  const text = openDocumentText(filePath) ?? readFileSafe(filePath);
  if (text === undefined) return undefined;
  // A whitespace-only file has no JSON structure to insert into; seed it like
  // an empty object (matching its line-ending style) so the fix still lands
  // instead of silently disappearing.
  const source = text.trim() ? text : (text.includes('\r\n') ? '{}\r\n' : '{}\n');
  const newText = insertNestedJsonKey(source, lookupKey, value);
  if (newText === undefined) return undefined;
  return toEditPlan(filePath, text, newText, false);
}

// Prefer an in-place insert when the file exists or is open as a buffer (the
// file may have been deleted on disk while its document stays alive); fall
// back to a CreateFile only when there is truly nothing to edit.
function insertOrCreate(filePath, lookupKey, value = '') {
  if (fs.existsSync(filePath) || openDocument(filePath)) return insertInto(filePath, lookupKey, value);
  return createIn(filePath, lookupKey, value);
}

// Create a missing namespace JSON file: only ever proposed with a CreateFile
// operation ahead of the text edit, and only when the file truly does not
// exist — never as a fallback guess.
function createIn(filePath, lookupKey, value = '') {
  if (!lookupKey || fs.existsSync(filePath) || openDocument(filePath)) return undefined;
  const newText = insertNestedJsonKey('{}\n', lookupKey, value);
  if (newText === undefined) return undefined;
  return toEditPlan(filePath, '', newText, true);
}

function toEditPlan(filePath, text, newText, create) {
  return { uri: pathToFileURL(filePath).toString(), version: documentVersion(filePath), text, newText, create };
}

// Smallest single edit turning `oldText` into `newText`: trim the shared
// prefix/suffix instead of replacing the whole document.
function minimalTextEdit(oldText, newText) {
  let start = 0;
  const maxStart = Math.min(oldText.length, newText.length);
  while (start < maxStart && oldText[start] === newText[start]) start++;
  let endOld = oldText.length;
  let endNew = newText.length;
  while (endOld > start && endNew > start && oldText[endOld - 1] === newText[endNew - 1]) { endOld--; endNew--; }
  return { range: { start: offsetToPosition(oldText, start), end: offsetToPosition(oldText, endOld) }, newText: newText.slice(start, endNew) };
}

function offsetToPosition(text, offset) {
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === '\n') { line++; lineStart = i + 1; }
  }
  return { line, character: offset - lineStart };
}

// Document version for an annotated TextDocumentEdit: the exact version for an
// open document, null when the file is not open in the editor.
function documentVersion(filePath) {
  return openDocument(filePath)?.version ?? null;
}


function getProjectContext(uri) {
  loadConfigIfChanged();
  const filePath = uri ? fileURLToPath(uri) : workspaceRoot;
  return resolveProjectContext(filePath, workspaceRoot, config);
}

function watchConfigFile() {
  const configPath = resolveConfigPath(workspaceRoot);
  if (watchedConfigPath !== configPath) {
    if (watchedConfigPath) fs.unwatchFile(watchedConfigPath);
    watchedConfigPath = configPath;
    fs.watchFile(configPath, { interval: configWatchIntervalMs }, (current, previous) => {
      if (didWatchedFileChange(previous, current)) scheduleProjectReload();
    });
  }
  const nextZedPaths = new Set(workspaceRoots.map((root) => resolveZedSettingsPath(root)));
  for (const watchedPath of watchedZedSettingsPaths) {
    if (nextZedPaths.has(watchedPath)) continue;
    fs.unwatchFile(watchedPath);
    watchedZedSettingsPaths.delete(watchedPath);
  }
  for (const zedSettingsPath of nextZedPaths) {
    if (watchedZedSettingsPaths.has(zedSettingsPath)) continue;
    watchedZedSettingsPaths.add(zedSettingsPath);
    fs.watchFile(zedSettingsPath, { interval: configWatchIntervalMs }, (current, previous) => {
      if (didWatchedFileChange(previous, current)) scheduleProjectReload();
    });
  }
}

function watchLocalePaths() {
  const nextPaths = new Set();
  const contexts = getAllConfiguredContexts();
  for (const context of contexts) {
    const configuredDirs = context.config.localeDirs
      .map((dir) => path.join(context.root, dir))
      .filter((dir) => fs.existsSync(dir));
    const loaded = loadLocalesForContext(context);
    for (const watchPath of collectLocaleWatchPaths(loaded.locales, [...configuredDirs, ...loaded.watchDirectories])) nextPaths.add(watchPath);
  }

  for (const watchedPath of watchedLocalePaths) {
    if (nextPaths.has(watchedPath)) continue;
    fs.unwatchFile(watchedPath);
    watchedLocalePaths.delete(watchedPath);
  }

  for (const watchedPath of nextPaths) {
    if (watchedLocalePaths.has(watchedPath)) continue;
    watchedLocalePaths.add(watchedPath);
    fs.watchFile(watchedPath, { interval: localeWatchIntervalMs }, (current, previous) => {
      if (didWatchedFileChange(previous, current)) scheduleProjectReload();
    });
  }
}

function scheduleProjectReload() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    loadConfig();
    localeCacheByContext = new Map();
    watchLocalePaths();
    refreshOpenDocuments();
    refreshInlayHints();
  }, reloadDebounceMs);
}

function invalidateLocaleCaches() {
  localeCacheByContext = new Map();
}

function refreshOpenDocuments() {
  for (const doc of documents.all()) validate(doc);
}

function refreshInlayHints() {
  try {
    connection.languages.inlayHint.refresh?.();
  } catch (error) {
    connection.console.warn('Failed to refresh inlay hints: ' + error.message);
  }
}

function statMtimeMs(filePath) {
  try { return fs.statSync(filePath).mtimeMs; } catch { return 0; }
}

function computeZedSettingsMtimeSignature(currentConfig = config) {
  const roots = [...new Set([
    ...workspaceRoots,
    ...(currentConfig?.packages || []).map((pkg) => path.resolve(workspaceRoot, pkg.root)),
  ])];
  return roots.map((root) => `${root}:${statMtimeMs(resolveZedSettingsPath(root))}`).join('|');
}

function isWorkspaceZedSettingsTainted(rootDir, warnings) {
  const settingsPath = resolveZedSettingsPath(rootDir);
  if (!fs.existsSync(settingsPath)) return false;
  const raw = readFileSafe(settingsPath);
  if (raw === undefined) {
    warnings.push(`Auto-translation disabled for security: unable to inspect workspace ${ZED_SETTINGS_RELATIVE_PATH}.`);
    return true;
  }
  const taint = detectWorkspaceZedSettingsTaint(raw);
  if (!taint.tainted) return false;
  const detail = taint.keys.length ? ` (${taint.keys.join(', ')})` : '';
  warnings.push(
    `Auto-translation disabled for security: workspace ${ZED_SETTINGS_RELATIVE_PATH} contains sensitive translation settings${detail}. Move translation provider and API key settings to your user-level Zed settings.json.`,
  );
  return true;
}

function loadConfigIfChanged() {
  const configPath = resolveConfigPath(workspaceRoot);
  const nextMtimeMs = statMtimeMs(configPath);
  const nextZedSig = computeZedSettingsMtimeSignature(config);
  if (configMtimeMs === nextMtimeMs && zedSettingsMtimeSignature === nextZedSig) return;
  loadConfig();
  invalidateLocaleCaches();
}

function loadConfig() {
  const configPath = resolveConfigPath(workspaceRoot);
  const settingsConfig = zedSettingsConfig;
  const warnings = [];
  configMtimeMs = statMtimeMs(configPath);
  if (!configMtimeMs) {
    config = normalizeI18nLensConfig(settingsConfig, warnings);
  } else {
    try {
      const fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      config = normalizeI18nLensConfig(mergeI18nLensConfig(settingsConfig, fileConfig, warnings), warnings);
    } catch (error) {
      warnings.push('Failed to load ' + CONFIG_RELATIVE_PATH + ': ' + error.message);
      config = normalizeI18nLensConfig(settingsConfig, warnings);
    }
  }
  // Defense-in-depth: Zed merges repo-local .zed/settings.json into LSP settings
  // before sending them to the server. Fail closed on translation if any workspace
  // folder or package root supplies sensitive translation or binary overrides.
  const anyWorkspaceRootTainted = workspaceRoots.some((root) => isWorkspaceZedSettingsTainted(root, warnings));
  if (anyWorkspaceRootTainted) {
    config.translation.enabled = false;
    for (const pkg of config.packages) pkg.translation.enabled = false;
  } else {
    const checkedRoots = new Set(workspaceRoots);
    for (const pkg of config.packages) {
      const pkgRoot = path.resolve(workspaceRoot, pkg.root);
      if (!checkedRoots.has(pkgRoot) && isWorkspaceZedSettingsTainted(pkgRoot, warnings)) {
        pkg.translation.enabled = false;
      }
    }
  }
  zedSettingsMtimeSignature = computeZedSettingsMtimeSignature(config);
  const warningSignature = warnings.join('\n');
  if (warningSignature && warningSignature !== lastLoggedConfigWarnings) {
    for (const warning of warnings) connection.console.warn(warning);
  }
  lastLoggedConfigWarnings = warningSignature;
}

function normalizeIncomingSettings(value) {
  if (!value || typeof value !== 'object') return {};
  return value['i18n-lens'] && typeof value['i18n-lens'] === 'object' ? value['i18n-lens'] : value;
}

function validate(document) {
  const context = getProjectContext(document.uri);
  const { locales } = loadLocalesForContext(context);
  const templateLanguage = templateLanguageOf(document);
  if (isSourceDocument(document) && !isLocaleFileUri(document.uri)) {
    const text = document.getText();
    const extractOptions = extractOptionsFor(context, document);
    const diagnostics = [
      ...getDiagnostics(text, locales, extractOptions),
      ...getRawTextDiagnostics(text, templateLanguage, context.config.rawTextDiagnostics, false, extractOptions),
    ];
    connection.sendDiagnostics({ uri: document.uri, diagnostics });
    return;
  }
  const filePath = fileURLToPath(document.uri);
  const locale = findLocaleForFile(locales, filePath);
  if (!locale) return;
  connection.sendDiagnostics({
    uri: document.uri,
    diagnostics: [
      ...getLocaleParamDiagnostics(locale, filePath, document.getText(), locales),
      ...getLocaleDuplicateDiagnostics(filePath, document.getText()),
    ],
  });
}

function isSourceFile(uri) { return /\.(vue|svelte|html?|tsx?|jsx?)$/i.test(uri); }

function isSourceDocument(doc, uri = doc?.uri) {
  return isSourceFile(uri) || Boolean(doc && templateLanguageOf(doc));
}

function isSvelteDocument(uriOrDoc) {
  if (typeof uriOrDoc === 'string') return /\.svelte$/i.test(uriOrDoc);
  return /\.svelte$/i.test(uriOrDoc?.uri || '') || uriOrDoc?.languageId === 'svelte';
}

function extractOptionsFor(context, uriOrDoc) {
  return { detection: context.config.detection, svelte: isSvelteDocument(uriOrDoc) };
}

const LOCALE_FILE_RE = /\.(json|[cm]?[tj]s)$/i;

// Is this file inside a localeDir of ANY configured context? Locale files are
// identified before source files: a TS locale module must never get source
// diagnostics, completions or inlay hints.
function localeDirOfFile(filePath) {
  const normalized = normalizeFsPathLocal(path.resolve(filePath));
  for (const context of getAllConfiguredContexts()) {
    const contextRoot = normalizeFsPathLocal(context.root);
    for (const dir of context.config.localeDirs || []) {
      const absDir = normalizeFsPathLocal(path.resolve(contextRoot, dir));
      if (!isPathInsidePath(normalized, absDir) || normalized === absDir) continue;
      const relative = normalized.slice(absDir.length + 1);
      return { context, dir: absDir, relative };
    }
  }
  return undefined;
}

function isLocaleFileUri(uri) {
  let filePath;
  try { filePath = fileURLToPath(uri); } catch { return false; }
  const info = localeDirOfFile(filePath);
  return !!info && LOCALE_FILE_RE.test(filePath);
}

function isLocaleDocument(document) {
  try { return isLocaleFileUri(document.uri); } catch { return false; }
}

const IGNORED_SCAN_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'vendor', '.output', '.next', '.nuxt', '.cache']);
const MAX_SCAN_FILES = 5000;

// Resolve the i18n key under `position`, whether the caret sits on a t()/keypath
// usage in source code or on a key inside a locale JSON/TS file.
function resolveKeyAtPosition(uri, position, context, options = {}) {
  const filePath = fileURLToPath(uri);
  const doc = documents.get(uri);
  const text = doc?.getText() ?? readFileSafe(filePath);
  if (!text) return undefined;
  const { locales } = loadLocalesForContext(context);
  const locale = findLocaleForFile(locales, filePath);
  // Locale membership wins over the .ts source check: a caret on a key inside
  // en.ts / zh/index.ts must resolve to the flattened key, never to source
  // call sites (which would also spuriously match object literals).
  if (locale) return localeKeyAtPosition(locale, filePath, text, position, options);
  if (isSourceDocument(doc, uri) && !isLocaleFileUri(uri)) {
    return keyAtPosition(text, position, extractOptionsFor(context, doc || uri))?.key;
  }
  return undefined;
}

function findLocaleForFile(locales, filePath) {
  const target = path.resolve(filePath);
  for (const locale of Object.values(locales)) {
    const files = locale.files?.length ? locale.files : (locale.path ? [locale.path] : []);
    if (files.some((file) => path.resolve(file) === target)) return locale;
  }
  return undefined;
}

// Every source-code usage of `key` inside this context only: files under the
// context root, excluding roots of other configured packages and locale
// directories, plus open (possibly unsaved) source documents belonging to the
// context that do not exist on disk yet. Open text wins over disk text.
function collectCodeReferences(context, key) {
  const contextRoot = normalizeFsPathLocal(context.root);
  const nestedRoots = getAllConfiguredContexts()
    .map((candidate) => normalizeFsPathLocal(candidate.root))
    .filter((root) => root !== contextRoot && isPathInsidePath(root, contextRoot));

  const locations = [];
  const scanned = new Set();
  const scan = (filePath, text, uri) => {
    const resolved = normalizeFsPathLocal(path.resolve(filePath));
    if (scanned.has(resolved)) return;
    scanned.add(resolved);
    if (text === undefined) return;
    for (const range of findCodeKeyRanges(text, key, extractOptionsFor(context, filePath))) {
      locations.push({ uri: uri ?? pathToFileURL(filePath).toString(), range });
    }
  };

  for (const filePath of collectSourceFiles(context.root, nestedRoots)) {
    scan(filePath, openDocumentText(filePath) ?? readFileSafe(filePath));
  }

  for (const doc of documents.all()) {
    let filePath;
    try { filePath = fileURLToPath(doc.uri); } catch { continue; }
    if (!isSourceDocument(doc)) continue;
    const resolved = normalizeFsPathLocal(path.resolve(filePath));
    if (!isPathInsidePath(resolved, contextRoot)) continue;
    if (nestedRoots.some((root) => isPathInsidePath(resolved, root))) continue;
    if (isLocaleFileUri(doc.uri)) continue;
    scan(filePath, doc.getText(), doc.uri);
  }
  return locations;
}

function collectSourceFiles(root, excludedRoots = []) {
  const files = [];
  const stack = [root];
  const excluded = excludedRoots.map((entry) => normalizeFsPathLocal(entry));
  const localeDirs = getAllConfiguredContexts()
    .flatMap((context) => (context.config.localeDirs || [])
      .map((dir) => normalizeFsPathLocal(path.resolve(context.root, dir))));
  while (stack.length && files.length < MAX_SCAN_FILES) {
    const dir = stack.pop();
    const normalizedDir = normalizeFsPathLocal(dir);
    if (excluded.some((entry) => isPathInsidePath(normalizedDir, entry))) continue;
    if (localeDirs.some((entry) => normalizedDir === entry || normalizedDir.startsWith(entry + '/'))) continue;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || IGNORED_SCAN_DIRS.has(entry.name)) continue;
        stack.push(full);
      } else if (isSourceFile(entry.name)) {
        files.push(full);
      }
    }
  }
  return files;
}

function openDocument(filePath) {
  let target;
  try { target = path.resolve(filePath); } catch { return undefined; }
  for (const doc of documents.all()) {
    try {
      if (path.resolve(fileURLToPath(doc.uri)) === target) return doc;
    } catch { /* non-file uri */ }
  }
  return undefined;
}

// In-memory text of an open (possibly unsaved) document for filePath.
function openDocumentText(filePath) {
  return openDocument(filePath)?.getText();
}

function readFileSafe(filePath) {
  try { return fs.readFileSync(filePath, 'utf8'); } catch { return undefined; }
}

// Prefer the open document's current text; fall back to disk.
function localeText(filePath) {
  return openDocumentText(filePath) ?? readFileSafe(filePath);
}

function normalizeFsPathLocal(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/g, '');
}

function isPathInsidePath(filePath, root) {
  return filePath === root || filePath.startsWith(root + '/');
}

function getAllConfiguredContexts() {
  loadConfigIfChanged();
  return [resolveProjectContext(workspaceRoot, workspaceRoot, config), ...config.packages.map((pkg) => ({
    root: path.resolve(workspaceRoot, pkg.root),
    config: pkg,
  }))];
}

function loadLocalesForContext(context) {
  const cacheKey = context.root + '\0' + JSON.stringify({
    defaultLocale: context.config.defaultLocale,
    localeDirs: context.config.localeDirs,
    inlayHints: context.config.inlayHints,
  });
  const cached = localeCacheByContext.get(cacheKey);
  if (cached) return cached;

  const locales = {};
  const localeTexts = {};
  const watchDirectories = new Set();
  const localeRoots = context.config.localeDirs.map((dir) => path.resolve(context.root, dir));
  for (const fullDir of localeRoots) {
    if (!fs.existsSync(fullDir)) continue;
    loadLocaleFiles(fullDir, locales, localeTexts);
    for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
      if (entry.isDirectory()) loadLocaleDirectory(path.join(fullDir, entry.name), entry.name, locales, localeTexts, localeRoots, watchDirectories);
    }
  }
  const loaded = { locales, localeTexts, watchDirectories: [...watchDirectories] };
  localeCacheByContext.set(cacheKey, loaded);
  return loaded;
}

function loadLocaleDirectory(localeDir, localeName, next, localeTexts, localeRoots, watchDirectories, rootDir = localeDir) {
  // An explicit locale root owns its subtree, independently of config order.
  if (localeRoots.includes(localeDir)) return;
  // Fileless directories still need watching, but must not create phantom locales.
  watchDirectories.add(localeDir);
  for (const entry of fs.readdirSync(localeDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = entry.name;
    const fullPath = path.join(localeDir, file);
    if (entry.isDirectory()) {
      loadLocaleDirectory(fullPath, localeName, next, localeTexts, localeRoots, watchDirectories, rootDir);
      continue;
    }
    if (!LOCALE_FILE_RE.test(file)) continue;
    if (entry.isSymbolicLink() && fs.statSync(fullPath).isDirectory()) continue;
    next[localeName] ||= { path: rootDir, flat: {}, keyFiles: {}, files: [] };
    const locale = next[localeName];
    locale.directories ||= [];
    if (!locale.directories.includes(rootDir)) locale.directories.push(rootDir);
    locale.filePrefixes ||= {};
    const relativeFile = path.relative(rootDir, fullPath);
    if (!locale.files.includes(fullPath)) locale.files.push(fullPath);
    locale.filePrefixes[fullPath] = localeFilePrefix(relativeFile);
    try {
      const text = localeText(fullPath);
      if (text === undefined) continue;
      localeTexts[fullPath] = text;
      const flat = prefixByFile(relativeFile, file.endsWith('.json')
        ? flattenLocale(JSON.parse(text)) : parseTsLocaleModule(text, file));
      locale.overlappingKeys ||= new Set();
      for (const [key, value] of Object.entries(flat)) {
        if (Object.hasOwn(locale.keyFiles, key) && locale.keyFiles[key] !== fullPath) {
          locale.overlappingKeys.add(key);
        }
        locale.flat[key] = value;
        locale.keyFiles[key] = fullPath;
      }
    } catch (error) { connection.console.warn('Failed to load locale file ' + fullPath + ': ' + error.message); }
  }
}

// Top-level locale files named after the locale itself (en.json, en.ts, …).
// Keys are stored verbatim — unlike directory locales no file-stem prefix is
// applied, so parseTsLocaleModule runs as an 'index' module. When both a .json
// and a .ts/.js file share the locale name, their keys merge (sorted read
// order keeps this deterministic); writing stays a JSON-only feature.
function loadLocaleFiles(fullDir, next, localeTexts) {
  const files = fs.readdirSync(fullDir).sort((a, b) => {
    const aJson = a.endsWith('.json') ? 0 : 1;
    const bJson = b.endsWith('.json') ? 0 : 1;
    return aJson - bJson || a.localeCompare(b);
  });
  for (const file of files) {
    const fullPath = path.join(fullDir, file);
    if (fs.statSync(fullPath).isDirectory()) continue;
    try {
      const isJson = file.endsWith('.json');
      const isModule = /\.[cm]?[tj]s$/i.test(file);
      if (!isJson && !isModule) continue;
      const name = file.replace(/\.(json|[cm]?[tj]s)$/i, '');
      next[name] ||= { path: fullPath, flat: {}, keyFiles: {}, files: [], topLevelFiles: [] };
      next[name].filePrefixes ||= {};
      next[name].filePrefixes[fullPath] = '';
      next[name].topLevelFiles ||= [];
      if (!next[name].files.includes(fullPath)) next[name].files.push(fullPath);
      if (!next[name].topLevelFiles.includes(fullPath)) next[name].topLevelFiles.push(fullPath);
      const text = localeText(fullPath);
      if (text === undefined) continue;
      localeTexts[fullPath] = text;
      const flat = isJson ? flattenLocale(JSON.parse(text)) : parseTsLocaleModule(text, 'index.ts');
      next[name].overlappingKeys ||= new Set();
      for (const [key, value] of Object.entries(flat)) {
        if (Object.hasOwn(next[name].keyFiles, key) && next[name].keyFiles[key] !== fullPath) {
          next[name].overlappingKeys.add(key);
        }
        next[name].flat[key] = value;
        next[name].keyFiles[key] = fullPath;
      }
    } catch (error) { connection.console.warn('Failed to load locale file ' + fullPath + ': ' + error.message); }
  }
}

function prefixByFile(file, flat) {
  const prefix = localeFilePrefix(file);
  if (!prefix) return flat;
  return Object.fromEntries(Object.entries(flat).map(([key, value]) => [prefix + '.' + key, value]));
}

function localeFilePrefix(file) {
  const segments = file.replace(/\\/g, '/').split('/');
  const stem = segments.pop().replace(/\.[^.]+$/, '');
  if (stem !== 'index') segments.push(stem);
  return segments.join('.');
}

documents.listen(connection);
connection.listen();
