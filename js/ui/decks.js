// Deck list: nested decks with due counts (new · learning · review).
// Decks can be hidden from this list (with their subdecks) and shown again from "Hidden decks".

import { h, menuSheet, promptDialog, confirmDialog, toast, sheet } from './components.js';
import { allDeckCounts } from '../sched/queue.js';
import { DEFAULT_DECK_ID } from '../db/collection.js';
import { rebuildFiltered, emptyFiltered } from '../sched/filtered.js';
import { isIOS, isStandalone } from '../util/platform.js';
import { STARTERS, starterOffered, markStarterOffered, addStarterDeck } from '../io/starter.js';

export async function render(app) {
  const col = app.col;
  app.setTitle('Decks');
  app.setActions(
    h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Create deck', title: 'Create deck', onclick: () => createDeck(app) },
      h('span', { 'aria-hidden': 'true', html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 10v6M9 13h6"/></svg>' })),
    h('a', { class: 'icon-btn', href: '#/help', 'aria-label': 'Help', title: 'Help' }, '?'),
    h('a', { class: 'icon-btn nav-narrow', href: '#/settings', 'aria-label': 'Settings', title: 'Settings' }, '⚙')
  );

  await col.rolloverIfNeeded();
  const counts = await allDeckCounts(col);
  const cardTotal = await col.cardCount();
  const banners = h('div');
  app.main.append(banners);
  renderBanners(app, banners, cardTotal);

  const decks = [...col.decks.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
  // Hide the empty Default deck once other decks exist (like Anki).
  const defaultEmpty = decks.length > 1 && (await col.count('cards', IDBKeyRange.bound([DEFAULT_DECK_ID, -Infinity, -Infinity], [DEFAULT_DECK_ID, Infinity, Infinity]), 'did_queue_due')) === 0;
  const visible = decks.filter((d) => !(d.id === DEFAULT_DECK_ID && defaultEmpty && !d.name.includes('::')));

  if (cardTotal === 0 && visible.length <= 1) {
    app.main.append(
      h('div', { class: 'empty card-surface' },
        h('h2', {}, 'No cards yet'),
        h('p', {}, 'Add your first card, import a deck from Anki (.apkg, .colpkg), a spreadsheet or Quizlet, or restore a backup.'),
        h('div', { class: 'row', style: { justifyContent: 'center', marginTop: '12px' } },
          h('button', { class: 'btn primary', type: 'button', onclick: () => chooseStarters(app) }, 'Add a ready-made deck…'),
          h('a', { class: 'btn', href: '#/add' }, 'Add a card'),
          h('a', { class: 'btn', href: '#/import' }, 'Import a deck'),
          h('a', { class: 'btn', href: '#/backup' }, 'Restore backup')))
    );
    if (!starterOffered(col)) chooseStarters(app, { firstRun: true });
    return;
  }

  // A deck is off the list when it, or any deck above it, is hidden.
  const byName = new Map(decks.map((d) => [d.name, d]));
  const hiddenUnder = (d) => d.name.split('::').some((_, i, parts) => byName.get(parts.slice(0, i + 1).join('::'))?.hidden);
  const hiddenDecks = visible.filter((d) => d.hidden);
  const shown = visible.filter((d) => !hiddenUnder(d));

  const list = h('ul', { class: 'decks card-surface', role: 'tree', 'aria-label': 'Decks' });
  const childrenOf = (name) => shown.filter((d) => d.name.startsWith(name + '::') && !d.name.slice(name.length + 2).includes('::'));
  const roots = shown.filter((d) => !d.name.includes('::') || !shown.some((p) => d.name.startsWith(p.name + '::') && p.name.split('::').length === d.name.split('::').length - 1));

  const addRow = (deck, depth) => {
    const kids = childrenOf(deck.name);
    const c = counts.get(deck.id) || { n: 0, l: 0, r: 0 };
    const short = deck.name.split('::').pop();
    const num = (v, cls, label) => h('span', { class: v ? cls : 'zero', 'aria-label': `${v} ${label}` }, String(v));
    const row = h('li', { class: 'deck-row', role: 'treeitem', 'aria-expanded': kids.length ? String(!deck.collapsed) : null, style: { paddingLeft: `${depth * 18}px` } },
      h('button', {
        class: `twisty${kids.length ? '' : ' none'}`, type: 'button', 'aria-label': deck.collapsed ? `Expand ${short}` : `Collapse ${short}`,
        onclick: async () => { deck.collapsed = !deck.collapsed; await col.saveDeck(deck); render2(); },
      }, kids.length ? (deck.collapsed ? '▶' : '▼') : ''),
      h('a', { class: `deck-name${deck.dyn ? ' filtered' : ''}`, href: `#/deck/${deck.id}` }, h('span', {}, short)),
      h('span', { class: 'counts' }, num(c.n, 'n', 'new'), num(c.l, 'l', 'learning'), num(c.r, 'r', 'to review')),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': `Options for ${short}`, onclick: () => deckMenu(app, deck) }, '⋮')
    );
    list.append(row);
    if (!deck.collapsed) for (const k of kids) addRow(k, depth + 1);
  };
  const render2 = () => {
    list.replaceChildren();
    for (const r of roots) addRow(r, 0);
    if (!roots.length) list.append(h('li', { class: 'deck-row muted', style: { padding: '0 16px' } }, 'All decks are hidden.'));
  };
  render2();

  // Hidden decks: a collapsed section under the list, each with "Unhide".
  let hiddenSection = null;
  if (hiddenDecks.length) {
    const hiddenList = h('ul', { class: 'decks card-surface', 'aria-label': 'Hidden decks', hidden: true });
    for (const d of hiddenDecks) {
      const c = counts.get(d.id) || { n: 0, l: 0, r: 0 };
      const due = c.n + c.l + c.r;
      hiddenList.append(h('li', { class: 'deck-row hidden-deck' },
        h('a', { class: 'deck-name', href: `#/deck/${d.id}` },
          h('span', { class: 'hidden-deck-name' }, h('span', {}, d.name.split('::').pop()),
            d.name.includes('::') ? h('small', { class: 'muted' }, d.name.split('::').slice(0, -1).join(' › ')) : null)),
        due ? h('span', { class: 'small muted' }, `${due} due`) : null,
        h('button', { class: 'btn compact', type: 'button', onclick: async () => { await setHidden(app, d, false); } }, 'Unhide')));
    }
    const label = `Hidden decks (${hiddenDecks.length})`;
    const toggle = h('button', { class: 'btn compact', type: 'button', 'aria-expanded': 'false' }, `${label} ▾`);
    toggle.addEventListener('click', () => {
      hiddenList.hidden = !hiddenList.hidden;
      toggle.setAttribute('aria-expanded', String(!hiddenList.hidden));
      toggle.textContent = `${label} ${hiddenList.hidden ? '▾' : '▴'}`;
    });
    hiddenSection = h('div', { class: 'hidden-decks' }, h('div', { class: 'row', style: { justifyContent: 'center' } }, toggle), hiddenList);
  }

  app.main.append(
    h('div', { class: 'row small muted', style: { justifyContent: 'flex-end', gap: '14px', margin: '0 6px 6px' } },
      h('span', { style: { color: 'var(--new)' } }, 'New'), h('span', { style: { color: 'var(--learn)' } }, 'Learning'), h('span', { style: { color: 'var(--review)' } }, 'Review')),
    list,
    hiddenSection,
    h('p', { class: 'small muted', style: { textAlign: 'center', marginTop: '16px' } }, `${cardTotal} cards`)
  );
}

async function setHidden(app, deck, hidden) {
  deck.hidden = hidden;
  await app.col.saveDeck(deck);
  toast(hidden ? `“${deck.name.split('::').pop()}” hidden. Find it under “Hidden decks” at the bottom.` : `“${deck.name.split('::').pop()}” is back on the list`);
  app.go('/');
}

function renderBanners(app, el, cardTotal) {
  const col = app.col;
  // Weekly backup reminder.
  const last = col.col.lastBackup || 0;
  const days = (Date.now() - last) / 86400000;
  if (cardTotal > 0 && days >= (col.settings.backupReminderDays || 7)) {
    el.append(h('div', { class: 'banner', role: 'note' },
      h('span', { class: 'spacer' }, last ? `Last backup ${Math.floor(days)} days ago.` : 'You have not backed up yet.'),
      h('a', { class: 'btn', href: '#/backup' }, 'Back up')));
  }
  // Install.
  const showInstall = () => {
    if (isStandalone() || el.querySelector('[data-install]')) return;
    if (app.installPrompt) {
      el.append(h('div', { class: 'banner', 'data-install': '' },
        h('span', { class: 'spacer' }, 'Install AnkiPWA for offline use and a full-screen app.'),
        h('button', { class: 'btn', type: 'button', onclick: async () => { app.installPrompt.prompt(); await app.installPrompt.userChoice; app.installPrompt = null; el.querySelector('[data-install]')?.remove(); } }, 'Install')));
    } else if (isIOS() && !sessionStorageGet('iosHintDismissed')) {
      const b = h('div', { class: 'banner', 'data-install': '' },
        h('span', { class: 'spacer' }, 'Install on iPhone: tap Share ', h('span', { 'aria-hidden': 'true', style: { display: 'inline-flex', verticalAlign: '-3px' }, html: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M8 7l4-4 4 4"/><path d="M6 11H5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1"/></svg>' }), ' then “Add to Home Screen”. Installing also protects your cards from Safari clearing storage.'),
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Dismiss', onclick: () => { sessionStorageSet('iosHintDismissed', '1'); b.remove(); } }, '✕'));
      el.append(b);
    }
  };
  showInstall();
  document.addEventListener('installable', showInstall, { once: true });
}

// Pick ready-made decks (all ticked by default). On first run this is asked once.
async function chooseStarters(app, { firstRun = false } = {}) {
  const boxes = STARTERS.map((st) => h('input', { type: 'checkbox', checked: true, 'aria-label': st.name }));
  const chosen = await sheet(firstRun ? 'Add ready-made decks?' : 'Ready-made decks', (close) => h('div', {},
    h('div', { class: 'list' }, STARTERS.map((st, i) =>
      h('label', { class: 'switch' }, h('span', {}, h('b', {}, st.name), h('span', { class: 'hint-text', style: { display: 'block' } }, st.blurb)), boxes[i]))),
    h('p', { class: 'small muted' }, 'Optional. Delete a deck any time from its ⋮ menu; add these again from the deck list or Import.'),
    h('div', { class: 'sheet-actions' },
      h('button', { class: 'btn', type: 'button', onclick: () => close([]) }, firstRun ? 'Start empty' : 'Cancel'),
      h('button', { class: 'btn primary', type: 'button', onclick: () => close(STARTERS.filter((_, i) => boxes[i].checked)) }, 'Add'))));
  if (chosen?.length) await installStarters(app, chosen);
  else if (firstRun) await markStarterOffered(app.col);
}

export async function installStarters(app, starters) {
  let cards = 0;
  try {
    for (const st of starters) {
      toast(`Adding ${st.name}…`, { ms: 60000 });
      cards += (await addStarterDeck(app.col, st)).cardsAdded;
    }
    toast(`Added ${cards} cards`);
  } catch (e) {
    console.error(e);
    toast(String(e.message || e), { ms: 6000 });
  }
  app.go('/');
}

function sessionStorageGet(k) { try { return localStorage.getItem(`ankipwa.${k}`); } catch { return null; } }
function sessionStorageSet(k, v) { try { localStorage.setItem(`ankipwa.${k}`, v); } catch {} }

async function createDeck(app, parent = '') {
  const name = await promptDialog('Create deck', { label: 'Deck name', value: parent ? `${parent}::` : '', hint: 'Use :: for subdecks, e.g. Telugu::Grammar', ok: 'Create' });
  if (!name?.trim()) return;
  await app.col.addDeck(name);
  app.go('/');
}

async function deckMenu(app, deck) {
  const col = app.col;
  if (deck.dyn) {
    await menuSheet(deck.name, [
      { label: 'Study', icon: '▶', onClick: () => app.go(`/review/${deck.id}`) },
      { label: 'Rebuild', icon: '↻', onClick: async () => { const n = await rebuildFiltered(col, deck.id); toast(`Rebuilt: ${n} cards`); app.go('/'); } },
      { label: 'Empty', icon: '⤴', onClick: async () => { await emptyFiltered(col, deck.id); toast('Cards returned to their decks'); app.go('/'); } },
      { label: deck.hidden ? 'Unhide' : 'Hide from deck list', icon: '👁', onClick: () => setHidden(app, deck, !deck.hidden) },
      { label: 'Delete', icon: '🗑', onClick: async () => { await col.deleteDeck(deck.id); toast('Filtered deck deleted; its cards went back to their decks'); app.go('/'); } },
    ]);
    return;
  }
  await menuSheet(deck.name, [
    { label: 'Study', icon: '▶', onClick: () => app.go(`/review/${deck.id}`) },
    { label: 'Add card here', icon: '+', onClick: () => app.go(`/add?did=${deck.id}`) },
    { label: 'Options', icon: '⚙', onClick: () => app.go(`/options/${deck.id}`) },
    { label: 'Browse cards', icon: '🔍', onClick: () => app.go(`/browse?q=${encodeURIComponent(`deck:"${deck.name}"`)}`) },
    { label: 'Statistics', icon: '📊', onClick: () => app.go(`/stats?did=${deck.id}`) },
    { label: 'Export', icon: '⇪', onClick: () => app.go(`/export?did=${deck.id}`) },
    { label: 'Add subdeck', icon: '📁', onClick: () => createDeck(app, deck.name) },
    { label: deck.hidden ? 'Unhide' : 'Hide from deck list', icon: '👁', onClick: () => setHidden(app, deck, !deck.hidden) },
    { label: 'Rename', icon: '✎', onClick: async () => {
      const name = await promptDialog('Rename deck', { label: 'Deck name', value: deck.name, ok: 'Rename' });
      if (!name?.trim()) return;
      try { await col.renameDeck(deck.id, name); app.go('/'); } catch (e) { toast(e.message); }
    } },
    deck.id === DEFAULT_DECK_ID ? null : { label: 'Delete', icon: '🗑', onClick: async () => {
      let n = 0;
      for (const id of col.deckSubtreeIds(deck.id)) n += await col.count('cards', IDBKeyRange.bound([id, -Infinity, -Infinity], [id, Infinity, Infinity]), 'did_queue_due');
      const ok = await confirmDialog('Delete deck?', `“${deck.name}”, its subdecks and ${n} card${n === 1 ? '' : 's'} will be deleted. Make a backup first if you might want them back.`, { ok: 'Delete', danger: true });
      if (!ok) return;
      await col.deleteDeck(deck.id);
      toast('Deck deleted');
      app.go('/');
    } },
  ]);
}
