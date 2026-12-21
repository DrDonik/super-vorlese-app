import {
  listBooks, saveBook, deleteBook, updateBookTitle, updateBookTags, updateBookThumb,
  addBookTag, getThumbs, uid, findAndBumpExistingBook, hashBook,
  getCompletionsMany, getCompletions, buildWorkTitleIndex, replaceBookFile,
  ensureContentHash, getMeta,
} from './storage.js';
import { moodById, moodIconUrl, splitMoods, splitWitness, moodRevealRowsHTML, moodWitnessRowsHTML } from './moods.js';
import {
  loadPdf, closePdf, renderThumbnail, readTitlePage, readWorkTitle, readWorkTitleFromBlob,
} from './pdf.js';
import { importBundle } from './bundle.js';
import { attachDebugViewportTrigger } from './debug-viewport.js';
import { closeSyncForBook, lookupRoom, getSavedRoomCode, formatRoomCode, isCompleteRoomCode } from './sync.js';
import { offerBook } from './offer.js';
import { applyCodeField } from './code-field.js';
import { showAlert, showConfirm, openDialog } from './dialog.js';
import { t, collator, formatDate, foldCase } from './i18n.js';

const ICON_PENCIL = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>`;

// Der Dateiname ist beim PDF-Import die einzige Titelquelle, und er kommt
// sauber geschrieben an. Ein Bindestrich gehört deshalb zum Titel selbst
// („Räuber-Hotzenplotz") und bleibt stehen; nur der Unterstrich steht für
// ein Leerzeichen, das ein Dateisystem nicht wollte.
function deriveTitle(filename) {
  return filename.replace(/\.pdf$/i, '').replace(/_+/g, ' ').replace(/\s+/g, ' ').trim() || t('title.untitled');
}

// --- Sorting ----------------------------------------------------------------
// The pills stay visible no matter how many books there are (they only vanish
// with an empty library, which is a visibly different screen): a control that
// appears and disappears as the shelf grows is exactly the kind of surprise
// this app's users should never have to explain to themselves.

const SORT_MODES = [
  { id: 'opened', labelKey: 'library.sort.opened' },
  { id: 'title', labelKey: 'library.sort.title' },
  { id: 'added', labelKey: 'library.sort.added' },
];

// Bedtime reading returns to the same book night after night, so the book you
// last read belongs on top. Until anything has been opened this is identical to
// 'added', because lastOpenedAt falls back to addedAt.
const DEFAULT_SORT = 'opened';
const SORT_STORAGE_KEY = 'library-sort';

function loadSortMode() {
  try {
    const stored = localStorage.getItem(SORT_STORAGE_KEY);
    if (SORT_MODES.some((m) => m.id === stored)) return stored;
  } catch {
    // Storage can be unavailable (private mode); the default is fine.
  }
  return DEFAULT_SORT;
}

function storeSortMode(mode) {
  try {
    localStorage.setItem(SORT_STORAGE_KEY, mode);
  } catch {
    // Not remembering the choice is a smaller failure than breaking the view.
  }
}

// numeric so „Band 2" precedes „Band 10"; base sensitivity so „Ätna" sorts with
// the A's and capitalisation never splits otherwise identical titles. Built from
// the language the app is running in, so a shelf reads in the order that
// language sorts in — Danish puts Å after Z, and a de-CH collator would not.
const titleCollator = collator({ numeric: true, sensitivity: 'base' });

// listBooks() delivers newest-added first and Array.prototype.sort is stable, so
// every mode falls back to that order for ties without comparing explicitly.
function sortBooks(books, mode) {
  if (mode === 'title') {
    return [...books].sort((a, b) => titleCollator.compare(a.title, b.title));
  }
  if (mode === 'opened') {
    const opened = (b) => b.lastOpenedAt ?? b.addedAt;
    return [...books].sort((a, b) => opened(b) - opened(a));
  }
  return books;
}

// --- Tags and filtering (issue #140) ----------------------------------------
// Organising the shelf is a power-user job — the parent who keeps the library,
// not the child or the grandparent who reads from it. So the filter row does
// not exist until there is something to filter: a library nobody has tagged
// looks exactly as it did before, and the book cards themselves are unchanged.
//
// Filtering, not grouping by tag: a book can carry several tags, so tag
// headings would either repeat a book on the shelf or need an arbitrary
// "primary tag" rule.
//
// Chips combine with AND: "Noch nicht gelesen" plus "Ab 7 Jahren" is the shelf
// a household actually asks for, and neither chip alone answers it. The boolean
// logic single select was meant to spare everyone stays out of sight — there is
// no operator to choose, and a chip that would leave the shelf empty is greyed
// out rather than tappable (rule 5), so no combination can match nothing.

const FILTER_DONE = 'done';
const FILTER_OPEN = 'open';
const TAG_FILTER_PREFIX = 'tag:';

const MAX_TAG_LENGTH = 20;

// Session-scoped on purpose, and deliberately not stored the way the sort mode
// is: a filter *hides* books, and nobody should open the app to a shelf that is
// silently half empty. A module-level value outlives the view being remounted
// (open a book, come back) and dies with the page — exactly the lifetime we
// want. Within a session the selected chips stay visible right above the grid,
// so the missing books are always explained and one tap each from coming back.
const activeFilters = new Set();

// Where the shelf stood when it was last left, in pixels. Same lifetime and the
// same reasoning as activeFilters above: the view is thrown away and rebuilt
// whenever a book, the camera or a shared session takes over the screen, so the
// position has to outlive the instance — but it must not outlive the session,
// where a remembered offset would explain nothing.
//
// Restoring the offset alone is not enough, which is why the view is also handed
// the book it is returning from: „Zuletzt gelesen" (the default order) moves
// that book to the front while it is open, so the old offset then points at a
// shelf that has shifted underneath it. See restoreScroll().
let lastScrollTop = 0;

function bookTags(book) {
  return Array.isArray(book.tags) ? book.tags : [];
}

// The one definition of "these are the same tag", used everywhere a tag is
// merged, matched or looked up. Only capitalisation is ignored: „Märchen" and
// „Marchen" stay distinct, because they are different words and folding them
// together would silently rewrite what the user typed.
function tagKey(tag) {
  return foldCase(tag);
}

function sameTag(a, b) {
  return tagKey(a) === tagKey(b);
}

// Compares the tag sets of one book, which hold no duplicates, so equal length
// plus containment is a full set comparison and the stored order is irrelevant.
function sameTags(a, b) {
  return a.length === b.length && a.every((tag) => b.includes(tag));
}

// Every tag in use, in the same order the A–Z titles get, so „3 Jahre" precedes
// „5 Jahre" precedes „10 Jahre". Tags sharing a key are merged onto the
// spelling encountered first; the edit dialog prevents variants from arising in
// the first place, but a shelf carrying both must not offer the same filter
// twice — and matchesFilter uses the same key, so the merged chip still finds
// the books holding the other spelling.
function collectTags(books) {
  const byKey = new Map();
  for (const book of books) {
    for (const tag of bookTags(book)) {
      if (!byKey.has(tagKey(tag))) byKey.set(tagKey(tag), tag);
    }
  }
  return [...byKey.values()].sort(titleCollator.compare);
}

// The chips on offer for the shelf in front of us. „Schon gelesen" / „Noch
// nicht gelesen" appear only as a pair and only while they actually divide the
// shelf: with every book finished — or none — one chip would show everything
// and the other nothing.
//
// Finished means the book has a shared-reading completion (ADR 11/12), the fact
// the app already records when two readers end a book together. No tag is ever
// written from how a book is used: closing one usually means "that's enough for
// tonight", so a tag put on that event would be wrong more often than right.
// The age recommendation an import sets (ADR 29) is the other kind of thing —
// it is printed on the title page, read off it, and never inferred.
//
// Which chips *exist* is derived from the whole shelf, never from what the
// active filters leave of it: a chip that vanished the moment it stopped
// matching would move the rest of the row out from under the finger, and would
// hide the very fact that there is no unread book about dragons. Which of them
// are usable right now is isChipDead() below instead — same chips, same places.
// Between the two, no filter and no combination of filters can produce an empty
// grid, which is the guarantee single select used to give.
function buildFilterChips(books, doneFlags) {
  const chips = [];
  const doneCount = doneFlags.filter(Boolean).length;
  if (doneCount > 0 && doneCount < books.length) {
    chips.push({ id: FILTER_DONE, label: t('library.filter.done') });
    chips.push({ id: FILTER_OPEN, label: t('library.filter.open') });
  }
  for (const tag of collectTags(books)) {
    chips.push({ id: `${TAG_FILTER_PREFIX}${tag}`, label: tag });
  }
  return chips;
}

function matchesFilter(book, isDone, filter) {
  if (filter === FILTER_DONE) return isDone;
  if (filter === FILTER_OPEN) return !isDone;
  const tag = filter.slice(TAG_FILTER_PREFIX.length);
  return bookTags(book).some((t) => sameTag(t, tag));
}

// AND across every selected chip. An empty selection is the whole shelf, which
// falls out of `every` on its own.
function matchesFilters(book, isDone, filters) {
  return [...filters].every((filter) => matchesFilter(book, isDone, filter));
}

// What the current selection leaves of a shelf, as indices into it, so a caller
// can carry its parallel arrays — thumbnails, completions — along without
// running the same comparison a second time.
function filteredIndices(books, doneFlags) {
  const kept = [];
  for (let i = 0; i < books.length; i++) {
    if (matchesFilters(books[i], doneFlags[i], activeFilters)) kept.push(i);
  }
  return kept;
}

// A chip is dead when adding it to the selection would leave the grid empty, so
// the row can only ever be walked into a shelf that still holds something
// (rule 5). Selected chips are never dead: removing a filter only ever widens
// the result, so the tap that undoes a choice is always available (rule 6).
//
// This is also what keeps „Schon gelesen" and „Noch nicht gelesen" apart
// without a rule of their own — no book is both, so pressing one empties the
// other by the same arithmetic that empties an unread-dragons chip.
function isChipDead(id, shownBooks, shownDoneFlags) {
  if (activeFilters.has(id)) return false;
  return !shownBooks.some((book, i) => matchesFilter(book, shownDoneFlags[i], id));
}

// Collapses whitespace and caps the length, so no chip can stretch the filter
// row out of shape. Returns '' for anything that isn't a usable tag.
function normalizeTag(raw) {
  return String(raw).replace(/\s+/g, ' ').trim().slice(0, MAX_TAG_LENGTH).trim();
}

// Hands a book already on the shelf what this version can read off its title
// page (ADR 29): the publisher's cover picture, and the age recommendation as a
// tag. Only the library's own PDF import comes here — re-adding the file is a
// deliberate act, so a cover that changes is the point of it rather than a
// surprise. A book arriving over a sync session never takes this path, and a
// shelf nobody drops PDFs onto therefore never rearranges itself.
//
// The book keeps its id, so the saved room code and the shared-reading keepsake,
// both keyed by it, stay with it. Only that id is passed in: reading a book was
// found by is a duplicate-detection snapshot, taken before the title page was
// read, and appending to *those* tags would write them back over a tag set in
// the meantime. addBookTag joins from the metadata as it stands instead — what
// the reader put on this book is theirs, and nothing here takes it off again.
async function refreshFromTitlePage(bookId, { cover, ageTag }) {
  if (cover) await updateBookThumb(bookId, cover);
  if (ageTag) await addBookTag(bookId, ageTag, sameTag);
}

// The same, for the two paths that have already done the thing that counts —
// taken a book on, or given it a new edition — and are only adding what the
// title page offers on top. A failure here must not be reported as „die Datei
// konnte nicht gelesen werden", which is what the import's own catch would say,
// and must not take the replacement out of the closing line: the file *was*
// replaced, and the reader has to be told that above all.
async function refreshFromTitlePageQuietly(bookId, { cover, ageTag }) {
  try {
    await refreshFromTitlePage(bookId, { cover, ageTag });
  } catch (err) {
    console.error('Titelseite konnte nicht nachgetragen werden', bookId, err);
  }
}

// Which book on the shelf a freshly imported file replaces, or none. A first
// answer from the snapshot taken at the start of the run; the write re-checks it
// against the shelf itself (see replaceBookFile). Only ever at exactly one
// candidate: with two the choice would be a guess, and a book replaced by
// mistake takes the right one's keepsake down with it (rule 5). The
// chosen candidate leaves the index, so two files of the same work in one go
// cannot both aim at the same book — the second one lands as a book of its own
// and says so in the closing line.
function takeSoleCandidate(byWorkTitle, workTitle) {
  if (!workTitle) return null;
  const candidates = byWorkTitle.get(workTitle);
  if (!candidates || candidates.length !== 1) return null;
  byWorkTitle.delete(workTitle);
  return candidates[0];
}

// How long the closing line of an import stays up. Longer than the one
// handleBundle() shows for a single file: this one ends a run that can take
// minutes, and it is read after looking up from something else (rule 4).
const SUMMARY_LINGER_MS = 8000;

// The closing line of an import run: a beginning, a middle and an end, and the
// end says what happened (rule 4).
//
// A single newly added file needs none — the new card on the shelf is the
// answer. A single *replaced* one very much does: its card looks exactly as it
// did, and whether the book was replaced or laid down beside itself is the one
// difference a person cannot see.
function importSummary({ files, unchanged, updated, added, replacedTitle, unreadable }) {
  const parts = [];
  if (files > 1) {
    parts.push(t('library.import.summary', { updated, added: added.length, unchanged }));
  }
  // A book on the shelf whose own file could not be read has no work title, so
  // nothing can be recognised as its newer edition and it quietly collects a
  // duplicate. That is said out loud, even when there would otherwise be
  // nothing to say: it is the one thing here that cannot be seen on the shelf.
  if (unreadable > 0) parts.push(t('library.import.unreadableShelf', { n: unreadable }));
  // Titles come last: they can be of any length, .library-status cuts a long
  // message off at its end, and the books they name are on the shelf anyway.
  if (files === 1 && updated === 1) {
    parts.push(t('library.import.replaced', { title: replacedTitle }));
  }
  // Named, not just counted: on a shelf of corrected books a title that comes
  // in as new is the one thing worth looking at, and the count alone would
  // leave the reader hunting for which it was.
  if (files > 1 && added.length > 0) {
    parts.push(t('library.import.summaryNew', { titles: added.join(', ') }));
  }
  return parts.join(' ');
}

// Serialises import runs; see handleImport().
let importQueue = Promise.resolve();

let tagLabelSeq = 0;

// The `action` showBookEdit reports when the user wants more than to be done
// with the dialog. Symbols rather than strings: identity comparison can't be
// misread, and neither can ever collide with a title.
const DELETE_REQUESTED = Symbol('delete-requested');
const DISCONNECT_REQUESTED = Symbol('disconnect-requested');
const REPLACE_REQUESTED = Symbol('replace-requested');

// „Buch bearbeiten": title, tags and deletion in one dialog, opened by the
// pencil that used to only rename. Putting tags on the existing button means
// the card gains no fourth control, so the shelf stays as quiet as it is for
// everyone who never tags. Tags are created here and nowhere else — there is no
// separate place to manage them, and one that no book carries any more is
// simply gone.
//
// Deleting lives here too (issue #143): on the cover it sat a fingerwidth from
// „Buch öffnen", so a child aiming for the book met a red warning instead —
// and the confirmation that follows is weak protection for someone who taps the
// bright button to make a surprise dialog go away. Behind the pencil it is
// reached only on purpose.
// „Trennen" lives here too (issue #133), not on the reader's code screen. It is
// the same move ADR 17 made for deleting: a control used a few times a year has
// no business on a surface used every evening — and since that screen now opens
// by itself after „Gemeinsam lesen", a red one-tap disconnect sat directly under
// the code somebody was in the middle of reading out. A Lese-Code
// belongs to the *book*, so the book's own dialog is where it is given up.
//
// Nothing in here is a draft (ADR 21). A tag is stored the moment its chip is
// tapped — `onTagsChange(tags)` does that and resolves falsy if it failed — and
// the title is stored by whoever called us, on every way out. So there is no
// „Speichern" and no „Abbrechen", only „Fertig".
//
// Resolves with { title, action, replaceFile? }, where action is
// DELETE_REQUESTED, DISCONNECT_REQUESTED, REPLACE_REQUESTED, or undefined for
// a plain „Fertig". REPLACE_REQUESTED carries the file picked for the
// replacement (ADR 41).
function showBookEdit({ title, type, tags, allTags, syncCode, onTagsChange }) {
  const content = document.createElement('div');
  content.className = 'book-edit-body';

  const tagSection = document.createElement('div');
  tagSection.className = 'book-edit-section';
  content.appendChild(tagSection);

  const label = document.createElement('div');
  label.className = 'dialog-field-label';
  label.id = `tag-picker-label-${++tagLabelSeq}`;
  label.textContent = t('bookEdit.tags');
  tagSection.appendChild(label);

  const picker = document.createElement('div');
  picker.className = 'tag-picker';
  picker.setAttribute('role', 'group');
  picker.setAttribute('aria-labelledby', label.id);
  tagSection.appendChild(picker);

  // Fold this book's tags onto the shelf's canonical spelling. collectTags()
  // merges „Gelesen" and „gelesen" into one chip, so without this a book
  // holding the losing spelling would show that chip unpressed — and pressing
  // it would save both spellings at once.
  let selected = new Set(
    tags.map((tag) => allTags.find((t) => sameTag(t, tag)) ?? tag),
  );
  const chips = new Map();
  // The last selection the store is known to hold. A write that fails puts the
  // chips back to it, so what is pressed stays something that was really saved.
  let committed = new Set(selected);
  let writeSeq = 0;

  // Says so in the dialog rather than through showAlert: dialogs are serialized
  // (see dialog.js), so an alert raised from inside this one would only appear
  // after it closes — long after the chip it is about.
  const error = document.createElement('div');
  error.className = 'book-edit-error';
  error.setAttribute('role', 'status');
  error.hidden = true;

  // Unhidden before it is filled, so the live region is already in the
  // accessibility tree when its text changes and the change is announced.
  const setError = (text) => {
    error.hidden = !text;
    error.textContent = text;
  };

  const paintChips = () => {
    for (const [tag, chip] of chips) {
      chip.setAttribute('aria-pressed', String(selected.has(tag)));
    }
  };

  // Writing on the tap is what makes the pressed chip a fact instead of a
  // promise the „Speichern" button used to keep (rule 3, issue #155). The
  // caller hands the writes to the store in tap order; only the newest of them
  // may still speak for the chips, because an older one settling afterwards
  // would paint over a tap that has been made since.
  const writeTags = async () => {
    const seq = ++writeSeq;
    const wanted = new Set(selected);
    let ok = false;
    try {
      ok = (await onTagsChange([...wanted])) !== false;
    } catch (err) {
      console.error('Fehler beim Speichern der Tags', err);
    }
    if (ok) committed = wanted;
    if (seq !== writeSeq) return;
    if (!ok) {
      selected = new Set(committed);
      paintChips();
    }
    setError(ok ? '' : t('bookEdit.tagsSaveFailed'));
  };

  const setSelected = (tag, on) => {
    if (on) selected.add(tag);
    else selected.delete(tag);
    chips.get(tag)?.setAttribute('aria-pressed', String(on));
    // Deliberately not awaited: the chip is already showing the new state and
    // writeTags answers for its own failure.
    writeTags();
  };

  const addChip = (tag) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'tag-chip';
    chip.textContent = tag;
    chip.setAttribute('aria-pressed', String(selected.has(tag)));
    chip.addEventListener('click', () => setSelected(tag, !selected.has(tag)));
    chips.set(tag, chip);
    picker.appendChild(chip);
  };

  // Every tag in the library, so tagging a book is picking, not retyping
  // (rule 8). A tag this book alone carries is part of that list already.
  for (const tag of allTags) addChip(tag);

  const newRow = document.createElement('div');
  newRow.className = 'tag-new';

  const newInput = document.createElement('input');
  newInput.type = 'text';
  newInput.className = 'dialog-input tag-new-input';
  newInput.placeholder = t('bookEdit.newTag');
  newInput.maxLength = MAX_TAG_LENGTH;
  newInput.autocomplete = 'off';
  newInput.setAttribute('aria-label', t('bookEdit.newTagLabel'));

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'tag-add';
  addBtn.textContent = t('common.add');

  const syncAddBtn = () => { addBtn.disabled = normalizeTag(newInput.value) === ''; };

  // Typing a tag that exists already — in any capitalisation — selects that one
  // instead of putting a near-duplicate next to it.
  const commitNewTag = () => {
    const tag = normalizeTag(newInput.value);
    if (tag) {
      const existing = [...chips.keys()].find((t) => sameTag(t, tag));
      if (!existing) addChip(tag);
      setSelected(existing ?? tag, true);
    }
    newInput.value = '';
    syncAddBtn();
    newInput.focus();
  };

  newInput.addEventListener('input', syncAddBtn);
  newInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    // While the cursor is in this field, Enter belongs to it: it adds the tag
    // rather than reaching the dialog, which would discard the half-typed word.
    e.preventDefault();
    e.stopPropagation();
    commitNewTag();
  });
  addBtn.addEventListener('click', commitNewTag);
  syncAddBtn();

  newRow.appendChild(newInput);
  newRow.appendChild(addBtn);
  tagSection.appendChild(newRow);
  tagSection.appendChild(error);

  // Only when there is a code to give up: an empty „Gemeinsam lesen" rubric in
  // every book's dialog would be a permanent question mark for the many books
  // that are never read together (same principle as the filter row in ADR 16).
  let stopBtn = null;
  if (syncCode) {
    const syncSection = document.createElement('div');
    syncSection.className = 'book-edit-section';

    const syncLabel = document.createElement('div');
    syncLabel.className = 'dialog-field-label';
    // „des Buches" is dropped: this is the book's own dialog, and the rubric
    // sits in a column of rubrics that all say what the line under them is.
    syncLabel.textContent = t('bookEdit.syncCode');
    syncSection.appendChild(syncLabel);

    const code = document.createElement('div');
    code.className = 'book-edit-sync-code';
    code.textContent = formatRoomCode(syncCode);
    syncSection.appendChild(code);

    const stopRow = document.createElement('div');
    stopRow.className = 'book-edit-actions';

    stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    // The language of the buttons that end the dialog, not of the „Hinzufügen"
    // it used to be an exact twin of one line above (issue #155). Standing on
    // its own it is outlined rather than bare; see .book-edit-actions.
    stopBtn.className = 'dialog-btn';
    stopBtn.textContent = t('bookEdit.disconnect');

    stopRow.appendChild(stopBtn);
    syncSection.appendChild(stopRow);
    content.appendChild(syncSection);
  }

  // „PDF ersetzen" (ADR 41). PDF only — a photographed book is never a
  // re-export of itself, and the camera is still the way to redo its pages.
  // The hidden <input> lives next to the button so the file picker opens
  // inside the same user-gesture tick as the tap, which is what iOS Safari
  // and an installed PWA need.
  let replaceInput = null;
  if ((type || 'pdf') === 'pdf') {
    const replaceSection = document.createElement('div');
    replaceSection.className = 'book-edit-actions';

    const replaceBtn = document.createElement('button');
    replaceBtn.type = 'button';
    // Same outlined neutral as „Trennen": a rare file-level action, and the
    // destructive one (ADR 40, delete) stays alone below the divider.
    replaceBtn.className = 'dialog-btn';
    replaceBtn.textContent = t('bookEdit.replacePdf');

    replaceInput = document.createElement('input');
    replaceInput.type = 'file';
    replaceInput.accept = '.pdf,application/pdf';
    replaceInput.hidden = true;

    replaceBtn.addEventListener('click', () => replaceInput.click());

    replaceSection.appendChild(replaceBtn);
    replaceSection.appendChild(replaceInput);
    content.appendChild(replaceSection);
  }

  return openDialog({
    title: t('bookEdit.title'),
    // Not focused on opening, and so not selected either: see dialog.js. What
    // is typed here is saved by every way out of this dialog, „Synchronisation
    // trennen" included — a way out that quietly dropped it would be the one
    // surprise this dialog can no longer afford now that „Abbrechen" is gone.
    // Deleting is the exception, and only because the book goes with it.
    input: { value: title, labelText: t('bookEdit.titleField'), autoFocus: false, allowEmpty: true },
    content: (close, inputEl) => {
      stopBtn?.addEventListener('click', () => close({
        title: inputEl.value,
        action: DISCONNECT_REQUESTED,
      }));
      // The picker's change event ends the dialog; a cancelled picker leaves
      // it open so the person can go on editing tags or close the normal way.
      replaceInput?.addEventListener('change', () => {
        const file = replaceInput.files?.[0];
        if (!file) return;
        close({ title: inputEl.value, action: REPLACE_REQUESTED, replaceFile: file });
      });
      return content;
    },
    dangerButton: { label: t('bookEdit.delete'), value: { action: DELETE_REQUESTED } },
    buttons: [
      { label: t('common.done'), primary: true, getValue: (titleValue) => ({ title: titleValue }) },
    ],
    cancelValue: (titleValue) => ({ title: titleValue }),
  });
}

export class LibraryView {
  constructor(root, { onOpenBook, onStartShared, onAddPhotos, onJoinRoom, revealBookId = null }) {
    this.root = root;
    this.revealBookId = revealBookId;
    this.onOpenBook = onOpenBook;
    this.onStartShared = onStartShared;
    this.onAddPhotos = onAddPhotos;
    this.onJoinRoom = onJoinRoom;
    this.thumbUrls = [];
    this.renderId = 0;
    this.sortMode = loadSortMode();
    // The shelf doubles as the book picker for „Gemeinsam lesen" (issue #133).
    // While this is on, a tap on a book starts a shared session with it instead
    // of opening it to read alone.
    this.selectMode = false;
    this.hasBooks = false;
    // Am window statt am Regal, deshalb aufzuräumen; siehe attachDropTarget().
    this.dropHandlers = null;
    this.dragDepth = 0;
    // The books, completions and chips the last render measured; see
    // refreshFilterBar(). Null until the first render, and again whenever the
    // shelf is empty.
    this.shelf = null;
  }

  async render() {
    this.root.innerHTML = `
      <div class="library">
        <header class="library-header">
          <div class="library-heading">
            <h1>${t('library.title')}</h1>
            <span class="library-count" hidden></span>
          </div>
          <div class="library-actions">
            <button class="add-book add-photos" type="button">
              <span>📷 ${t('library.photograph')}</span>
            </button>
            <label class="add-book add-import">
              <input class="import-input" type="file" accept="application/pdf,.pdf,.vorlese,.zip,application/zip,application/octet-stream" multiple hidden />
              <span>📥 ${t('library.import')}</span>
            </label>
            <button class="add-book select-cancel" type="button" hidden>${t('common.cancel')}</button>
          </div>
        </header>
        <div class="library-status" hidden></div>
        <div class="library-sort" role="group" aria-label="${t('library.sortGroup')}" hidden></div>
        <div class="library-filter" role="group" aria-label="${t('library.filterGroup')}" hidden></div>
        <div class="library-grid"></div>
        <div class="library-drop" hidden>
          <div class="library-drop-card">📥 ${t('library.dropTarget')}</div>
        </div>
      </div>
    `;

    // Fünf Taps auf die Überschrift blenden die Viewport-Diagnose ein; siehe
    // debug-viewport.js. Die Überschrift trägt sonst keine Funktion, und eine
    // installierte Web-App hat keine Adressleiste für einen Schalter.
    attachDebugViewportTrigger(this.root.querySelector('.library-header h1'));

    const importInput = this.root.querySelector('.import-input');
    importInput.addEventListener('change', (e) => this.handleImport(e.target.files));

    this.attachDropTarget();

    const photoBtn = this.root.querySelector('.add-photos');
    photoBtn.addEventListener('click', () => this.onAddPhotos?.());

    this.root.querySelector('.select-cancel')
      .addEventListener('click', () => this.setSelectMode(false));

    this.buildSortBar();

    await this.renderGrid();
    this.restoreScroll();
  }

  // Puts the shelf back where it was left (issue #174). Coming back from a book
  // used to drop everyone at the very top, which is only where they were if they
  // had never scrolled — with two dozen books, the one just read was off screen.
  //
  // The offset is restored first, then handed to revealBook(): if the card of the
  // book we are returning from is not in view, the offset is stale — its book
  // moved to the front under „Zuletzt gelesen", or the shelf was re-sorted while
  // the book was open — and the card wins.
  restoreScroll() {
    const grid = this.root.querySelector('.library-grid');
    if (!grid) return;
    grid.scrollTop = lastScrollTop;

    if (!this.revealBookId) return;
    const id = this.revealBookId;
    // Consumed on the first render: every later one follows an action of the
    // user's own (sorting, filtering, editing), and scrolling back to this book
    // then would be the view fighting the hand that moved it.
    this.revealBookId = null;
    // Tab continues from the book that was just read instead of starting over at
    // the top of the page — mount() can only park the focus on the container,
    // because the shelf does not exist yet when it runs. preventScroll because
    // revealBook() already decided what is on screen. On a tap this costs
    // nothing: the app rings :focus-visible only.
    this.revealBook(id)?.querySelector('.book-open')?.focus({ preventScroll: true });
  }

  // Follows one book through a rebuild: if the shelf left its card off screen,
  // the card is brought back, centred so its neighbours stand on both sides and
  // the shelf reads as the same shelf. A card that is fully visible is left
  // exactly where it is — the shelf must not shift for a book that never moved.
  //
  // Returns the card, so callers can put the focus back on the control they
  // destroyed by rebuilding. No card means the book is gone or the active filters
  // no longer hold it, and then nothing scrolls at all: there is nothing to
  // show, and hunting for it would only lose the place the shelf still has.
  revealBook(bookId) {
    const grid = this.root.querySelector('.library-grid');
    if (!grid || !bookId) return null;
    const card = grid.querySelector(`.book-card[data-book-id="${CSS.escape(bookId)}"]`);
    if (!card) return null;

    const gridBox = grid.getBoundingClientRect();
    const cardBox = card.getBoundingClientRect();
    if (cardBox.top < gridBox.top || cardBox.bottom > gridBox.bottom) {
      card.scrollIntoView({ block: 'center' });
    }
    return card;
  }

  buildSortBar() {
    const bar = this.root.querySelector('.library-sort');
    for (const mode of SORT_MODES) {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'sort-pill';
      pill.dataset.mode = mode.id;
      pill.textContent = t(mode.labelKey);
      pill.setAttribute('aria-pressed', String(mode.id === this.sortMode));
      pill.addEventListener('click', () => this.setSortMode(mode.id));
      bar.appendChild(pill);
    }
  }

  // For the handful of actions that rearrange the whole shelf rather than change
  // one book on it: sorting and filtering answer at the front of the shelf, and
  // an import puts its new books there in every order but A–Z. Reading „nichts
  // ist passiert" off an unchanged screen-full halfway down would be worse than
  // the move.
  scrollToTop() {
    const grid = this.root.querySelector('.library-grid');
    if (grid) grid.scrollTop = 0;
  }

  async setSortMode(mode) {
    if (mode === this.sortMode) return;
    this.sortMode = mode;
    storeSortMode(mode);
    for (const pill of this.root.querySelectorAll('.sort-pill')) {
      pill.setAttribute('aria-pressed', String(pill.dataset.mode === mode));
    }
    await this.renderGrid();
    this.scrollToTop();
  }

  // Turns the shelf into the book picker for „Gemeinsam lesen" and back. What
  // leaves is everything that is not choosing a book: the two add buttons, and
  // (via CSS) the pencil and the mood strip on every card, which would open a
  // dialog instead of starting the session. What stays is the sort pills and the
  // filter chips — arranging and narrowing the shelf *is* finding the book, and
  // a household that has tagged its books wants those chips exactly now.
  //
  // The grid is rebuilt rather than patched so the tile and the cards can never
  // disagree about which mode they are in; renderGrid() carries the scroll
  // position over, so the books do not move under the finger that is about to
  // pick one.
  async setSelectMode(on) {
    if (this.selectMode === on) return;
    this.selectMode = on;
    this.root.querySelector('.library').classList.toggle('select-mode', on);
    this.root.querySelector('.select-cancel').hidden = !on;
    // The tile carries the same instruction, but it scrolls away with the books;
    // the header stays, right beside the „Abbrechen" that ends the mode.
    this.root.querySelector('.library-header h1').textContent =
      t(on ? 'sync.selectPrompt' : 'library.title');
    for (const el of this.root.querySelectorAll('.add-photos, .add-import')) el.hidden = on;

    await this.renderGrid();

    // Focus would otherwise be stranded on <body>: entering the mode replaces
    // the „Gemeinsam lesen" tile the dialog returned focus to, and leaving it
    // replaces the card that was just chosen. Programmatic focus does not raise
    // a focus ring after a tap (the app rings :focus-visible only), so this
    // costs a mouse or touch user nothing.
    //
    // preventScroll, or the focus would undo the position renderGrid() just
    // carried over: both targets are the first tile in the grid, and a browser
    // scrolls a focused element into view by default — so picking a book from
    // halfway down the shelf started by throwing the shelf back to the top.
    if (on) this.root.querySelector('.library-grid .book-open')?.focus({ preventScroll: true });
    else this.root.querySelector('.connect-card')?.focus({ preventScroll: true });
  }

  // Wie viele Bücher gerade auf dem Regal stehen, neben der Überschrift. Passiv
  // und leise: das ist eine Auskunft über das Regal, kein drittes Bedienelement
  // neben den beiden Knöpfen daneben — und deshalb auch nicht im <h1>, dessen
  // fünf Taps die Viewport-Diagnose öffnen.
  //
  // Bei aktivem Filter steht die Gesamtzahl dabei. Das ist die eigentliche
  // Arbeit dieser Zeile: Sie ist die Rückmeldung auf den Tipp auf einen Chip
  // (Regel 3) und sagt geradeheraus, dass gerade etwas versteckt ist, statt es
  // nur aus der Färbung der Chips ableiten zu lassen (Regel 7). Der eine Fall,
  // in dem die Chips kein Buch übrig lassen — das Regal ändert sich unter einer
  // schon getroffenen Auswahl, siehe renderGrid() — trägt hier „0 von 12".
  //
  // Das leere Regal zeigt nichts: Dort steht der eigene Text, und „0 Bücher"
  // wäre eine zweite Auskunft über dieselbe Leere.
  renderCount(shown, total) {
    const el = this.root.querySelector('.library-count');
    if (!el) return;
    el.hidden = total === 0;
    if (total === 0) {
      el.textContent = '';
      return;
    }
    el.textContent = shown === total
      ? t('library.count', { n: total })
      : t('library.countFiltered', { n: total, shown });
  }

  // Rebuilt on every render rather than once like the sort pills, because the
  // chips themselves come and go as books are tagged, finished or deleted —
  // and because which of them are dead changes with every tap on a neighbour.
  //
  // Takes the books the grid is about to show so it can answer "would this chip
  // leave anything?" against exactly that shelf; see isChipDead().
  renderFilterBar(chips, shownBooks, shownDoneFlags) {
    const bar = this.root.querySelector('.library-filter');
    if (!bar) return;
    bar.hidden = chips.length === 0;
    bar.innerHTML = '';
    for (const chip of chips) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'filter-chip';
      el.dataset.filter = chip.id;
      el.textContent = chip.label;
      el.setAttribute('aria-pressed', String(activeFilters.has(chip.id)));
      // disabled rather than aria-disabled: a chip that cannot narrow anything
      // has nothing to say when tapped, and a real disabled button also drops
      // out of the tab order instead of costing a keyboard user a stop.
      el.disabled = isChipDead(chip.id, shownBooks, shownDoneFlags);
      el.addEventListener('click', () => this.setFilter(chip.id));
      bar.appendChild(el);
    }
  }

  // Redraws the chip row from the shelf the last render measured, without going
  // back to storage. Everything the greying needs — the books, their tags, their
  // completions — was already in hand a moment ago, so which chips this tap just
  // killed can be shown at once instead of after a read.
  refreshFilterBar() {
    if (!this.shelf) return;
    const { books, doneFlags, chips } = this.shelf;
    const kept = filteredIndices(books, doneFlags);
    this.renderFilterBar(chips, kept.map((i) => books[i]), kept.map((i) => doneFlags[i]));
    // Mit derselben Begründung wie die Chips selbst: Bliebe der Zähler bis nach
    // dem Speicher-Zugriff stehen, zeigte er einen Lidschlag lang eine Zahl, die
    // die Reihe darüber schon widerlegt hat.
    this.renderCount(kept.length, books.length);
  }

  // Chips toggle one by one and combine with AND. Tapping a pressed chip drops
  // that one filter: the control that hid the books brings them back, so there
  // is no separate „Alle" chip to look for (rule 6). Nothing here has to guard
  // against an empty shelf — a chip that would produce one is already dead.
  async setFilter(id) {
    if (!activeFilters.delete(id)) activeFilters.add(id);
    // renderFilterBar rebuilds the row, so the chip that was just activated is
    // destroyed and focus would fall back to <body> — leaving a keyboard user
    // to tab in from the top of the page again. Put focus back on the chip's
    // replacement, but only if it had focus: on a tap it does not, and forcing
    // it there would raise a focus ring nobody asked for. The tapped chip is
    // always there to receive it: pressed chips are never dead, and a chip that
    // was just unpressed only widened the shelf.
    const hadFocus = this.root.querySelector('.library-filter .filter-chip:focus') !== null;
    const keepFocus = () => {
      if (!hadFocus) return;
      this.root.querySelector(`.library-filter [data-filter="${CSS.escape(id)}"]`)?.focus();
    };

    // Before the await, not only after it. renderGrid() goes to storage first,
    // and until it comes back the row on screen still offers the neighbours this
    // tap has just killed — two quick taps walked straight past the greying into
    // the empty shelf it exists to prevent. The row now answers the first tap on
    // the spot, so the second one lands on a chip that is already dead.
    this.refreshFilterBar();
    keepFocus();

    await this.renderGrid();
    keepFocus();
    this.scrollToTop();
  }

  async renderGrid() {
    const grid = this.root.querySelector('.library-grid');
    if (!grid) return;

    // Tag this run. If a newer renderGrid() starts while we're awaiting, the
    // stale run bails out at the next checkpoint instead of clobbering the
    // newer DOM or leaking its object URLs.
    const renderId = ++this.renderId;
    const isStale = () => this.renderId !== renderId;

    const allBooks = sortBooks(await listBooks(), this.sortMode);
    if (isStale()) return;
    // Read by the „Gemeinsam lesen" dialog, which offers the „choose a book"
    // path only when there is one to choose. Kept in step here because this is
    // the render that draws the tile the dialog is opened from.
    this.hasBooks = allBooks.length > 0;

    const sortBar = this.root.querySelector('.library-sort');
    if (sortBar) sortBar.hidden = allBooks.length === 0;

    if (allBooks.length === 0) {
      activeFilters.clear();
      this.shelf = null;
      this.renderFilterBar([], [], []);
      this.renderCount(0, 0);
      grid.innerHTML = '';
      grid.appendChild(this.buildConnectTile());
      const empty = document.createElement('div');
      empty.className = 'empty';
      // No „importiere ein geteiltes Buch": since ADR 17 the app hands out no
      // book files any more, so the third way to a book is the one the tile
      // above offers — a Lesepartner sends it over when you join their session.
      //
      // Der dritte Satz steht nur dort, wo die Geste existiert (siehe
      // .empty-drop-hint in style.css): auf dem iPad wäre er ein Hinweis auf
      // etwas, das die Finger im Regal nicht können.
      empty.innerHTML = `
        <p>${t('library.empty.title')}</p>
        <p>${t('library.empty.body')}</p>
        <p class="empty-drop-hint">${t('library.empty.dropHint')}</p>
      `;
      grid.appendChild(empty);
      this.cleanupThumbUrls();
      return;
    }

    // Fetch all thumbnails in one batch so the build loop below is fully
    // synchronous: after this last await there is no interleaving point, so
    // the latest run always completes its DOM swap atomically. Loaded for the
    // whole shelf, not just the visible part — the filter chips are derived
    // from the completions of every book, and filtering afterwards keeps that
    // single batch as the last await.
    const [allThumbs, allCompletions] = await Promise.all([
      getThumbs(allBooks.map((b) => b.id)),
      getCompletionsMany(allBooks.map((b) => b.id)),
    ]);
    if (isStale()) return;

    const doneFlags = allCompletions.map((list) => list.length > 0);
    const chips = buildFilterChips(allBooks, doneFlags);
    // A chip we were filtering by can disappear under us — the last book
    // carrying that tag gets deleted or retagged, or finishing the final open
    // book collapses the „gelesen" pair. Drop just that one filter rather than
    // leaving a filter active that nothing on screen explains; the rest of the
    // selection is still on the row, still explaining the shelf it produced.
    for (const filter of activeFilters) {
      if (!chips.some((c) => c.id === filter)) activeFilters.delete(filter);
    }
    const allTags = collectTags(allBooks);
    // What refreshFilterBar() answers the next tap from, so the greying does not
    // have to wait for a second trip to storage. Everything it holds is measured
    // right here, and every render replaces it.
    this.shelf = { books: allBooks, doneFlags, chips };

    const kept = filteredIndices(allBooks, doneFlags);
    const books = kept.map((i) => allBooks[i]);
    const thumbs = kept.map((i) => allThumbs[i]);
    const completionsLists = kept.map((i) => allCompletions[i]);

    // After the filtering, because a chip is dead or alive relative to the
    // shelf that is about to be drawn.
    this.renderFilterBar(chips, books, kept.map((i) => doneFlags[i]));
    this.renderCount(books.length, allBooks.length);

    const newUrls = [];
    const fragment = document.createDocumentFragment();
    fragment.appendChild(this.buildConnectTile());
    // The one way to an empty shelf that greying out cannot close: not a tap —
    // no live chip can produce this and no pressed chip is ever unpressable —
    // but the shelf changing under a selection that is already made. Take the
    // last 7+ book the two of them had finished off „Ab 7 Jahren", and „Schon
    // gelesen" plus „Ab 7 Jahren" is suddenly nobody.
    //
    // Dropping a filter to repair it was rejected: the shelf would answer an
    // edit to one book by showing a dozen others, which is a bigger surprise
    // than the empty shelf and a worse lie about what was asked for (rule 7).
    // The chips above are lit, they are the explanation, and either of them
    // takes one tap to undo — so the way out is the same one that got here.
    if (books.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.innerHTML = `
        <p>${t('library.noMatch.title')}</p>
        <p>${t('library.noMatch.body')}</p>
      `;
      fragment.appendChild(empty);
    }
    for (let i = 0; i < books.length; i++) {
      const book = books[i];
      // „Buch öffnen" is a real button covering the whole card, with cover,
      // title and the other controls layered over it (issue #128). The card
      // itself used to be a div[role="button"] holding buttons — invalid ARIA,
      // and the reason the click handler had to sort out which of them was
      // meant. Cover, title and page count carry pointer-events: none, so a tap
      // anywhere on them still falls through to the open button; the pencil and
      // the mood strip sit above it and catch their own taps.
      const card = document.createElement('div');
      card.className = 'book-card';
      card.dataset.bookId = book.id;
      card.innerHTML = `
        <button class="book-open" type="button"></button>
        <div class="book-cover"></div>
        <div class="book-title"></div>
        <div class="book-meta"></div>
        <button class="book-action book-edit" type="button" aria-label="${t('library.book.edit')}">${ICON_PENCIL}</button>
      `;
      const openBtn = card.querySelector('.book-open');
      // The one signal a screen-reader user gets that the shelf is picking a
      // book rather than opening one — the prompt tile is passive text, and a
      // live region announcing it would fire unreliably across ATs.
      openBtn.setAttribute(
        'aria-label',
        this.selectMode
          ? t('library.book.readTogether', { title: book.title })
          : t('library.book.open', { title: book.title }),
      );
      const titleEl = card.querySelector('.book-title');
      titleEl.textContent = book.title;
      card.querySelector('.book-meta').textContent = t('common.pages', { n: book.pageCount });

      const cover = card.querySelector('.book-cover');
      const thumb = thumbs[i];
      if (thumb) {
        const url = URL.createObjectURL(thumb);
        newUrls.push(url);
        const img = document.createElement('img');
        img.src = url;
        img.alt = '';
        cover.appendChild(img);
      } else {
        cover.classList.add('no-cover');
        // In a span of its own rather than on the cover, which also holds the
        // mood strip: aria-hidden on the cover would take that button with it.
        const glyph = document.createElement('span');
        glyph.textContent = '📖';
        glyph.setAttribute('aria-hidden', 'true');
        cover.appendChild(glyph);
      }

      // The most recent shared-reading completion surfaces as a strip of mood
      // miniatures along the bottom of the cover; tapping it opens the full
      // history rather than the book, so the cover tap still goes straight to
      // reading (issue #65).
      const completions = completionsLists[i];
      if (completions.length > 0) {
        const latest = completions[completions.length - 1];
        const strip = document.createElement('button');
        strip.type = 'button';
        strip.className = 'book-mood-strip';
        strip.setAttribute('aria-label', t('library.book.moods', { title: book.title }));
        // A row of every distinct mood from the latest read: the shared ones,
        // then each reader's own — the cover's at-a-glance memory of the book. A
        // witnessed read (issue #82) shows both children's distinct moods, shared
        // first, the same way.
        let stripIds;
        if (latest.witnessed) {
          const { shared, aOnly, bOnly } = splitWitness(latest.a || [], latest.b || []);
          stripIds = [...shared, ...aOnly, ...bOnly];
        } else {
          const { mineOnly, ours, theirsOnly } = splitMoods(latest.mine || [], latest.theirs || []);
          stripIds = [...ours, ...mineOnly, ...theirsOnly];
        }
        for (const id of stripIds) {
          const mood = moodById(id);
          if (!mood) continue;
          const img = document.createElement('img');
          img.src = moodIconUrl(mood.slug);
          img.alt = '';
          strip.appendChild(img);
        }
        strip.addEventListener('click', (e) => {
          e.stopPropagation();
          this.openMoodHistory(book, completions);
        });
        cover.appendChild(strip);
      }

      // A real button needs no keydown handling of its own: Enter and Space
      // activate it, and the other controls are siblings rather than children,
      // so nothing has to be filtered back out of this click.
      openBtn.addEventListener('click', () => {
        if (this.selectMode) this.onStartShared?.(book.id);
        else this.onOpenBook(book.id);
      });

      const editBtn = card.querySelector('.book-edit');
      editBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        editBtn.disabled = true;
        const initialTags = bookTags(book);
        // Every tag tap is written on its own (ADR 21), chained so that two
        // quick taps reach the store in the order they were made. The chain is
        // extended the moment a write is asked for, which also makes it the
        // thing to wait on before rebuilding the shelf from that store.
        let tagWrites = Promise.resolve();
        let writtenTags = null;
        const onTagsChange = (tags) => {
          const sorted = [...tags].sort(titleCollator.compare);
          const write = tagWrites.then(async () => {
            const saved = await updateBookTags(book.id, sorted);
            if (saved) {
              writtenTags = sorted;
              book.tags = sorted;
            }
            return saved;
          });
          // A failed write must not stall the chain; the dialog hears about it
          // through the promise handed back to it.
          tagWrites = write.catch(() => {});
          return write;
        };
        // A code that is about to be on screen is a code about to be read out,
        // so this dialog puts the book on offer exactly as the reader's sync
        // panel does (ADR 33) — the gap issue #175 was about. Codes belonging to
        // rooms that no longer exist were already forgotten at startup
        // (pruneDeadRooms), so a dead one shows nothing here and offers nothing.
        const syncCode = getSavedRoomCode(book.id);
        if (syncCode) offerBook(book.id, syncCode);
        let edited;
        try {
          edited = await showBookEdit({
            title: book.title,
            type: book.type,
            tags: initialTags,
            allTags,
            syncCode,
            onTagsChange,
          });
        } finally {
          editBtn.disabled = false;
          // The dialog returns focus to whatever had it on opening — this
          // button — but it does that while the button is still disabled, so
          // the focus fell to <body> and a keyboard user had to start over at
          // the top of the page. Now that it can take focus again, put it back.
          // It matters most on the delete path: the confirmation that follows
          // would otherwise have nothing to return to either.
          editBtn.focus();
        }
        // The title is dropped on this path on purpose: renaming a book and
        // deleting it are opposite intents, and the confirmation names the
        // title the book actually still has. Tags written along the way go with
        // the book itself.
        if (edited.action === DELETE_REQUESTED) {
          await this.confirmAndDelete(book);
          return;
        }
        // The last chip tap can still be in flight: the shelf must not be
        // rebuilt from a store that is one write behind what the user saw.
        await tagWrites;
        const tagsChanged = writtenTags !== null && !sameTags(writtenTags, initialTags);

        const newTitle = edited.title.trim();
        // „Fertig" is never disabled — that would trap whoever cleared the
        // field (rule 7) — so an emptied field means the book keeps the title
        // it has, and the unchanged card says so.
        const titleChanged = newTitle !== '' && newTitle !== book.title;
        let titleFailed = false;
        if (titleChanged) {
          let saved;
          try {
            saved = await updateBookTitle(book.id, newTitle);
          } catch (err) {
            console.error('Fehler beim Speichern', err);
            titleFailed = true;
          }
          // Gone while the dialog was open (deleted in another tab). Nothing was
          // written, so rebuild the shelf — the card simply goes away, which is
          // the truth. An error message would be about a book that no longer is.
          if (saved === false) {
            await this.renderGrid();
            return;
          }
          if (!titleFailed) {
            book.title = newTitle;
            titleEl.textContent = newTitle;
            openBtn.setAttribute('aria-label', t('library.book.open', { title: newTitle }));
          }
        }

        // After the rename, so the line names the book by the title it now
        // carries. A failed rename does not hold this up: it was asked for
        // separately and the two have nothing to do with each other.
        if (edited.action === DISCONNECT_REQUESTED) {
          closeSyncForBook(book.id);
          // Nothing on the shelf shows a book's sync state, so without a word
          // here the tap would have no visible result at all (rule 3).
          this.showStatus(t('library.disconnected', { title: book.title }));
        }

        let replaced = false;
        if (edited.action === REPLACE_REQUESTED && edited.replaceFile) {
          replaced = await this.replaceBookPdf(book, edited.replaceFile);
        }

        // Changed tags can add or drop a filter chip, and can push this very
        // book out of the active filters, so the shelf has to be rebuilt. A new
        // title only moves the card under A–Z; the other orders keep it where
        // it is, and then there is nothing to rebuild at all. A replacement
        // can bring in a new age tag off the title page and a new cover, so
        // rebuilds for the same reason.
        if (tagsChanged || replaced || (titleChanged && !titleFailed && this.sortMode === 'title')) {
          await this.renderGrid();
          // „Anton" was „Zebra" a moment ago and now sits at the other end of
          // the shelf: follow it, or renaming a book would look like losing it.
          // The rebuild also destroyed the pencil this focus came from, so it
          // goes back on the new card's — the same book, the same control.
          // Nothing moves when a removed tag took the book out of the active
          // filters: revealBook() finds no card, and the shelf stays put.
          this.revealBook(book.id)?.querySelector('.book-edit')?.focus({ preventScroll: true });
        }

        // Last, so the shelf behind the message already shows what did survive.
        if (titleFailed) {
          await showAlert({ message: t('library.titleSaveFailed') });
        }
      });

      fragment.appendChild(card);
    }

    // Commit synchronously: replace the grid, then swap in the new URLs and
    // revoke the batch they replace.
    //
    // Replacing the children drops the scroll position, so it is carried across
    // the swap: a rebuild is the shelf redrawing itself, not the user asking to
    // go anywhere, and being thrown to the top after renaming a book or taking a
    // tag off one is exactly the surprise rule 7 warns about. Read here rather
    // than at the top of the method because the awaits above leave the user free
    // to keep scrolling. Where a rebuild *is* a move — sorting, filtering, an
    // import that puts new books at the front — the caller asks for the top
    // itself. A shelf that got shorter simply clamps, so a book that leaves the
    // active filters takes nothing with it.
    const scrollTop = grid.scrollTop;
    grid.innerHTML = '';
    grid.appendChild(fragment);
    grid.scrollTop = scrollTop;
    const oldUrls = this.thumbUrls;
    this.thumbUrls = newUrls;
    for (const url of oldUrls) URL.revokeObjectURL(url);
  }

  // The status line floating over the shelf, in three parts: one step of a running
  // job (setStatus), a message that stands for a few seconds unless something
  // newer takes its place (showStatus), and nothing at all (clearStatus).
  //
  // All three do nothing when the line is not on screen, and that is the point
  // rather than defensiveness: an import is queued behind another one and the
  // chain outlives the view (see handleImport), so a run can begin after the
  // shelf has left the screen — a book was opened meanwhile. The books belong
  // in the shelf, not on the line, so the run carries on and renderGrid() shows
  // the result whenever the reader comes back. Before this, the missing element
  // threw and the queued import was lost without a word.
  setStatus(message) {
    const status = this.root.querySelector('.library-status');
    if (!status) return;
    status.hidden = false;
    status.textContent = message;
  }

  clearStatus() {
    const status = this.root.querySelector('.library-status');
    if (status) status.hidden = true;
  }

  showStatus(message, holdMs = 4000) {
    this.setStatus(message);
    setTimeout(() => {
      // Re-read: the line may have been replaced, or may have gone with the
      // view, in the seconds this waited.
      const status = this.root.querySelector('.library-status');
      if (status && status.textContent === message) status.hidden = true;
    }, holdMs);
  }

  // „PDF ersetzen" from the edit dialog (ADR 41). The book keeps its id, its
  // keepsake and its tags; the file, pageCount, contentHash, workTitle and
  // (if the title page says so) cover and age tag change. The previous
  // contentHash is appended to the book's provenance by replaceBookFile so a
  // partner's device can match it on the next shared reading.
  //
  // Returns whether a replacement was actually written. The caller uses this
  // to decide whether to rebuild the shelf — a new age tag can add a filter
  // chip, a new cover changes the card, so the grid cannot stand as it is.
  async replaceBookPdf(book, file) {
    // The old file's hash records the predecessor in the book's provenance.
    // A legacy book may have none yet (ensureContentHash supports that), so
    // compute it before the transaction overwrites the old bytes — otherwise
    // the partner cannot adopt the replacement through either match path
    // (ADR 41). A failure or a null return (book gone, file unreadable) must
    // stop the replacement, not swallow it: writing the new file anyway
    // would silently lose the predecessor, and the partner would see a
    // bundle with no ancestor to match.
    let oldHash;
    try {
      oldHash = await ensureContentHash(book.id);
    } catch (err) {
      console.error('Vorgänger-Hash konnte nicht berechnet werden', err);
      await showAlert({ message: t('library.replace.failed') });
      return false;
    }
    if (!oldHash) {
      // Two cases hide under the same null: the book is gone, or the
      // metadata is still there but the PDF file is missing (ensureContentHash
      // reads bookKey(id), and a book with no fileBlob yields null even
      // though listBooks() would still show it). A card the person can
      // see must not fail silently — one by one:
      if (await getMeta(book.id)) {
        await showAlert({ message: t('library.replace.failed') });
      }
      return false;
    }
    let pdf;
    try {
      pdf = await loadPdf(file);
    } catch (err) {
      console.error('PDF konnte nicht gelesen werden', file.name, err);
      await showAlert({ message: t('library.replace.unreadable', { name: file.name }) });
      return false;
    }
    try {
      const pageCount = pdf.numPages;
      const [contentHash, workTitle, { cover, ageTag }] = await Promise.all([
        hashBook({ type: 'pdf', fileBlob: file }),
        readWorkTitle(pdf),
        readTitlePage(pdf),
      ]);
      // No `soleWorkTitle` and no index check: this is a deliberate, single-
      // book action the person just took on this exact id, and the race
      // ADR 40's soleWorkTitle guards against is not possible here.
      let written;
      try {
        written = await replaceBookFile(book.id, {
          fileBlob: file, pageCount, contentHash, workTitle,
        });
      } catch (err) {
        console.error('PDF ersetzen fehlgeschlagen', err);
        await showAlert({ message: t('library.replace.failed') });
        return false;
      }
      if (!written) {
        // The book was deleted while the picker was open. Nothing to say to
        // the person — the card is already gone from the shelf.
        return false;
      }
      // A Lese-Code pointing to the edition that just left is no longer the
      // code of the file behind it, same as in the library's drop-import
      // replace path (ADR 40).
      closeSyncForBook(book.id);
      await refreshFromTitlePageQuietly(book.id, { cover, ageTag });
      this.showStatus(t('library.replace.done', { title: book.title }));
      return true;
    } finally {
      await closePdf(pdf);
    }
  }

  // Reached from the „Buch bearbeiten" dialog, which has closed by the time
  // this runs — dialogs are serialized and never stack (see dialog.js). Getting
  // here already takes two deliberate taps, so the confirmation is not there to
  // slow the path down; it is there to say what this particular book costs.
  //
  // Deleting is the ordinary end of a book's life in this app (ADR 36) and the
  // pages come back with the camera, so the plain question is the right one for
  // most books. What does not come back is the mood history: deleteBook takes
  // the completion records with it, and a re-photographed book is a new id with
  // an empty one. Those evenings are the only thing on this path that no repeat
  // of the original action restores, so they — and nothing else — are named.
  async confirmAndDelete(book) {
    // Read fresh rather than reusing the list the card's mood strip was built
    // from: this number is about to be put in front of someone as the reason to
    // think again, and it is one lookup on a path used a few times a year.
    //
    // A failed read falls back to the plain question rather than up the stack.
    // The sentence is the reason to think again, not a precondition of asking —
    // a store that cannot be read must not turn the tap into nothing happening,
    // which is the one outcome this dialog exists to rule out (rule 3). It is
    // also barely reachable: the shelf read every book's completions to build
    // the card that was just tapped, so getting here means the store broke in
    // between, and then the plain question is the honest one.
    const evenings = (await getCompletions(book.id).catch(() => [])).length;
    let message = t('library.delete.question', { title: book.title });
    // „gehen verloren" is the camera's word for the same kind of loss in the
    // same kind of dialog („Die Fotos gehen verloren."), so the app says it the
    // one way (rule 1).
    if (evenings > 0) message += ` ${t('library.delete.evenings', { n: evenings })}`;
    const confirmed = await showConfirm({
      title: t('library.delete.title'),
      message,
      confirmLabel: t('library.delete.confirm'),
      destructive: true,
    });
    if (!confirmed) return;
    closeSyncForBook(book.id);
    try {
      await deleteBook(book.id);
    } catch (err) {
      // The same principle one step further on: a delete that quietly does not
      // happen leaves the book on the shelf with nothing said, and the user has
      // every reason to believe it is gone. Saying so is the only honest
      // outcome — there is nothing here to retry on their behalf.
      console.error('Löschen fehlgeschlagen', err);
      await showAlert({ message: t('library.deleteFailed') });
      return;
    }
    await this.renderGrid();
  }

  // Shows every time this book was finished together, newest first: the date
  // plus that read's moods in the same „Ich / Wir / Du" layout as the reveal, so
  // the history is a faithful keepsake of each finish. An ordinary dialog: it
  // used to copy the overlay's looks while building its own escape, focus and
  // background handling — a third set beside dialog.js and the reader's panel,
  // and the one without a focus trap (issue #122). All it really needs of its
  // own is a wider card whose list scrolls, which is what `cardClass` carries.
  openMoodHistory(book, completions) {
    const fmtDate = (ts) =>
      formatDate(ts, { day: 'numeric', month: 'long', year: 'numeric' });

    const list = document.createElement('ul');
    list.className = 'mood-history-list';
    list.innerHTML = [...completions].reverse().map((c) => `
      <li class="mood-history-entry">
        <div class="mood-history-date">${fmtDate(c.completedAt)}</div>
        ${c.witnessed ? moodWitnessRowsHTML(c.a || [], c.b || []) : moodRevealRowsHTML(c.mine || [], c.theirs || [])}
      </li>`).join('');

    openDialog({
      title: book.title,
      cardClass: 'mood-history-card',
      content: list,
      buttons: [{ label: t('common.close'), value: undefined, primary: true }],
      cancelValue: undefined,
    });
  }

  // The permanent first tile in the library: starts a synced reading session
  // with a partner. Framed around the intent ("read together"), not as a third
  // way to import a book — joining may fetch the book, or use a copy you have.
  // Carries no controls of its own, so unlike a book card it can simply be the
  // button rather than needing one layered over it (issue #128).
  //
  // While a book is being picked it stays in place and becomes the instruction
  // instead. Taking it out would shift the whole shelf by one cell, moving the
  // book the reader was just looking at; and its corner is where „Gemeinsam
  // lesen" always sits, so it is the one spot where the explanation is looked
  // for. Quiet grey rather than a signal colour: per ADR 4 green means connected
  // and red means destructive, and this is neither.
  buildConnectTile() {
    if (this.selectMode) {
      const prompt = document.createElement('div');
      prompt.className = 'book-card connect-card connect-prompt';
      prompt.innerHTML = `
        <span class="book-cover connect-cover" aria-hidden="true">👥</span>
        <span class="book-title">${t('sync.selectPrompt')}</span>
      `;
      return prompt;
    }
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'book-card connect-card';
    tile.setAttribute('aria-label', t('sync.activity'));
    tile.innerHTML = `
      <span class="book-cover connect-cover" aria-hidden="true">👥</span>
      <span class="book-title">${t('sync.activity')}</span>
      <span class="book-meta">${t('sync.tileHint')}</span>
    `;
    tile.addEventListener('click', () => this.startShared());
    return tile;
  }

  // „Gemeinsam lesen" used to ask for a Lese-Code and nothing else,
  // which only ever served the person who had been given one. Whoever holds the
  // book — often the grandparent — was sent away empty-handed, because a code
  // can only be created inside a book, behind a control in the reader nothing
  // in the library points at (issue #133). Both ways out now stand side by side
  // here, in the reader panel's order so the two screens read alike (rule 1).
  //
  // A wrong code returns to this same dialog with what was typed still in the
  // field, rather than dropping back to the shelf: a mistyped character should
  // cost one keystroke to repair, not six (rule 5).
  async startShared() {
    let code = '';
    for (;;) {
      const chosen = await this.askShared(code);
      if (!chosen) return;
      if (chosen.select) {
        await this.setSelectMode(true);
        return;
      }
      code = chosen.code;
      let room;
      try {
        room = await lookupRoom(code);
      } catch (err) {
        await showAlert({ title: t('sync.activity'), message: err.message || t('sync.connectFailed') });
        continue;
      }
      // Fetching the book (or reusing a local copy) and opening the reader
      // synced to the room is shared with the reader's own "Verbinden" field —
      // see openRoom in main.js.
      await this.onJoinRoom?.(room);
      return;
    }
  }

  // Resolves with { select: true }, { code }, or null when cancelled.
  //
  // Gebaut wie das Sync-Panel im Leser, Stück für Stück: derselbe Satz, dieselbe
  // Reihenfolge, dieselben Klassen, dieselbe Knopfreihe. Die Bibliotheksfassung
  // war davon abgedriftet und stapelte drei Knöpfe über die volle Breite —
  // „Buch auswählen", „Verbinden" und darunter, an der Stelle, an der jeder
  // andere Dialog dieser App sein Ja stehen hat, „Abbrechen" (Regel 1).
  //
  // „Verbinden" sitzt deshalb wieder in der Knopfreihe neben „Abbrechen", und
  // das Ausgrauen bis zum sechsten Zeichen und Enter im Feld kommen jetzt von
  // openDialog selbst statt von einer zweiten Verdrahtung hier.
  //
  // Dass genau einer den Code erstellt und der andere ihn eintippt, sagen die
  // zwei gespiegelten Rubriken an den Wegen selbst. Als Absatz über den Knöpfen
  // musste man es lesen, behalten und dann auf sie anwenden — und wer beide
  // Male „erstellen" wählt, bekommt zwei verschiedene Codes und keine Meldung
  // (Regeln 5 und 8).
  askShared(prefill) {
    const content = document.createElement('div');
    content.className = 'shared-start';

    const createSection = document.createElement('div');
    createSection.className = 'sync-create-section';

    const createLabel = document.createElement('div');
    createLabel.className = 'sync-path-label';
    createLabel.textContent = t('sync.createLabel');

    // Anders als im Leser wird hier zuerst ein Buch gewählt; der Code kommt
    // danach auf dem Bildschirm, den die Auswahl öffnet. Was der Knopf einbringt,
    // steht in der Rubrik darüber, also muss er es nicht noch einmal sagen.
    const selectBtn = document.createElement('button');
    selectBtn.type = 'button';
    selectBtn.className = 'sync-create-btn';
    selectBtn.textContent = t('sync.start.selectBook');

    createSection.appendChild(createLabel);
    createSection.appendChild(selectBtn);

    const or = document.createElement('div');
    or.className = 'sync-or';
    or.textContent = t('common.or');

    const joinSection = document.createElement('div');
    joinSection.className = 'sync-join-section';

    const joinLabel = document.createElement('div');
    joinLabel.className = 'sync-path-label';
    joinLabel.textContent = t('sync.joinLabel');
    joinSection.appendChild(joinLabel);

    // Das Feld bekommt den Fokus nur, wenn es das Einzige ist, was hier zu tun
    // ist (leeres Regal), oder wenn ein abgelehnter Code darin steht und
    // überschrieben werden will. Sonst stünde die Telefontastatur vor der
    // Hälfte des Dialogs, bevor er gelesen ist.
    const focusCode = !this.hasBooks || Boolean(prefill);

    return openDialog({
      title: t('sync.activity'),
      message: t('sync.panel.desc'),
      input: {
        value: prefill,
        placeholder: t('sync.code'),
        label: t('sync.code'),
        autoFocus: focusCode,
        setup: applyCodeField,
        validate: isCompleteRoomCode,
      },
      content: (close, inputEl) => {
        // openDialog hängt sein Feld über den Inhalt; hier gehört es unter die
        // Rubrik des zweiten Weges, weil der erste darüber steht. appendChild
        // verschiebt es dorthin, samt der Verdrahtung, die der Dialog behält.
        joinSection.appendChild(inputEl);
        // Nichts zu wählen auf einem leeren Regal, also wird dieser Weg nicht
        // angeboten — er könnte nur in eine leere Auswahl führen (Regel 5).
        if (this.hasBooks) {
          content.appendChild(createSection);
          content.appendChild(or);
        }
        content.appendChild(joinSection);
        selectBtn.addEventListener('click', () => close({ select: true }));
        return content;
      },
      buttons: [
        { label: t('common.cancel'), value: null },
        { label: t('sync.connect'), primary: true, getValue: (code) => ({ code }) },
      ],
      cancelValue: null,
    });
  }

  // ── Eine PDF ins Regal ziehen ───────────────────────────────────────
  // Ziel ist das ganze Fenster, kein abgegrenztes Feld: wer eine Datei zieht,
  // zielt nicht, sondern lässt los, wo die Hand gerade ist — ein kleines Ziel
  // wäre vor allem eine Gelegenheit, danebenzutreffen (Regel 5). Sichtbar wird
  // es erst, wenn wirklich eine Datei über dem Fenster hängt: davor hätte das
  // Regal ein dauerhaftes Drop-Feld für eine Geste zu tragen, die es auf dem
  // Tablet nicht gibt, und im Moment des Ziehens ist es zugleich die einzige
  // Gelegenheit, bei der die Funktion überhaupt auffallen kann (Regel 3).
  //
  // Angenommen wird der Drop von handleImport(), also auf demselben Weg wie der
  // Dateidialog. Mehrfachauswahl, Dublettenerkennung über den contentHash,
  // Titelseite (ADR 29), die Meldung bei einem falschen Format und der
  // Fortschritt in .library-status gelten damit unverändert — ein zweiter
  // Importpfad, der davon abdriften könnte, entsteht hier nicht. Ein Ordner
  // fällt dabei durch dieselbe Prüfung wie am Dateidialog: er ist kein PDF und
  // wird mit derselben Meldung abgewiesen.
  attachDropTarget() {
    // Am window und nicht am Regal: die Bibliothek füllt zwar den Bildschirm,
    // ihre Ränder sind aber nicht die des Fensters, und ein Drop im Rand soll
    // nicht am Verbotszeichen aus main.js hängenbleiben.
    const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
    // Über einem offenen Dialog läge die Rückmeldung hinter dem Modal, und im
    // Auswahlmodus lautet die Frage auf dem Bildschirm gerade „welches Buch
    // lesen wir", nicht „welches kommt dazu".
    const allowed = () => !this.selectMode && !document.querySelector('.dialog-overlay');

    // dragenter/dragleave feuern auch für jedes Kind unter dem Zeiger, deshalb
    // gezählt und nicht geschaltet: erst wenn die letzte Ebene verlassen ist,
    // ist die Datei wirklich aus dem Fenster heraus.
    this.dragDepth = 0;

    this.dropHandlers = {
      dragenter: (e) => {
        if (!hasFiles(e)) return;
        this.dragDepth++;
        this.setDropActive(allowed());
      },
      // Bewusst ohne hasFiles(): manche Browser reichen beim dragleave keine
      // types mehr mit, und ein verschluckter Abzug liesse das Overlay stehen,
      // bis die Ansicht wechselt. Ohne die Abfrage kann höchstens ein dragleave
      // zu viel kommen — von einem Zug ohne Datei, der nie hochgezählt hat —,
      // und den fängt die Null unten ab. Zwei Züge gleichzeitig gibt es nicht.
      dragleave: () => {
        this.dragDepth = Math.max(0, this.dragDepth - 1);
        if (this.dragDepth === 0) this.setDropActive(false);
      },
      dragover: (e) => {
        if (!hasFiles(e) || !e.dataTransfer) return;
        // preventDefault() hat main.js bereits erledigt; hier steht nur, was ein
        // Loslassen über dem Regal bedeuten würde.
        e.dataTransfer.dropEffect = allowed() ? 'copy' : 'none';
      },
      drop: (e) => {
        this.dragDepth = 0;
        this.setDropActive(false);
        if (!hasFiles(e) || !allowed()) return;
        this.handleImport(e.dataTransfer.files);
      },
    };
    for (const [type, handler] of Object.entries(this.dropHandlers)) {
      window.addEventListener(type, handler);
    }
  }

  setDropActive(on) {
    const overlay = this.root.querySelector('.library-drop');
    if (overlay) overlay.hidden = !on;
  }

  async handleImport(fileList) {
    const files = Array.from(fileList || []);
    const importInput = this.root.querySelector('.import-input');
    if (importInput) importInput.value = '';
    if (files.length === 0) return;
    const pdfs = [];
    const bundles = [];
    for (const f of files) {
      const ext = f.name.includes('.') ? f.name.split('.').pop().toLowerCase() : '';
      if (ext === 'pdf' || f.type === 'application/pdf') {
        pdfs.push(f);
      } else if (ext === 'vorlese' || ext === 'zip' || f.type === 'application/zip') {
        bundles.push(f);
      } else {
        await showAlert({ message: t('library.import.unsupported', { name: f.name }) });
      }
    }
    // One run after another. Two overlapping imports would each work from
    // their own snapshot of the shelf and could replace the same book from two
    // different views of it — and on an iPad they would hold twice as many PDFs
    // open at once. Nothing stopped a second drop before: the window is the
    // whole drop target, and the file dialog stays available while a run is in
    // flight.
    //
    // Queued rather than refused, so no drop is lost (rule 7). The chain lives
    // in the module, like the scroll position above, so it survives the view
    // being remounted — a book opened and closed again mid-import must not
    // start a second run beside the first.
    importQueue = importQueue.then(async () => {
      if (pdfs.length > 0) await this.handleFiles(pdfs);
      for (const bundle of bundles) await this.handleBundle([bundle]);
    }).catch((err) => {
      // Both handlers report their own failures on screen; this only keeps a
      // rejection from poisoning the chain for every later import.
      console.error('Import fehlgeschlagen', err);
    });
    await importQueue;
  }

  async handleBundle(fileList) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;
    this.setStatus(t('library.import.reading', { name: files[0].name }));
    let message;
    try {
      const { title } = await importBundle(files[0], { dedupe: true });
      message = t('library.import.imported', { title });
    } catch (err) {
      console.error('Import fehlgeschlagen', err);
      message = t('library.import.failed', { error: err.message || err });
    }
    this.showStatus(message);
    await this.renderGrid();
    this.scrollToTop();
  }

  async handleFiles(filesOrFileList) {
    const files = Array.isArray(filesOrFileList) ? filesOrFileList : Array.from(filesOrFileList || []);
    if (files.length === 0) return;
    this.setStatus(t('library.import.preparing'));

    // Once per run, not once per file: ordering the shelf by work title costs
    // one PDF opened per book the first time (ADR 40), and nothing at all
    // afterwards, because the title is then in the book's metadata.
    //
    // A shelf that cannot be read must not stop the import: without an index
    // nothing is replaced and every file lands as a new book, which is exactly
    // where this stood before ADR 40.
    const { index: byWorkTitle, unreadable } = await buildWorkTitleIndex(
      readWorkTitleFromBlob,
      (done, total) => {
        this.setStatus(t('library.import.indexing', { done, total }));
      },
    ).catch((err) => {
      console.error('Werktitel-Index konnte nicht gebaut werden', err);
      return { index: new Map(), unreadable: 0 };
    });

    let unchanged = 0;
    let updated = 0;
    let replacedTitle = null;
    const addedTitles = [];

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      this.setStatus(t('library.import.processing', { index: i + 1, total: files.length, name: file.name }));
      try {
        const pdf = await loadPdf(file);
        try {
          const pageCount = pdf.numPages;
          // Re-importing a book the user already has resurfaces the existing copy
          // (moved to the front) rather than creating a confusing duplicate.
          const contentHash = await hashBook({ type: 'pdf', fileBlob: file });
          const existing = await findAndBumpExistingBook(contentHash, { type: 'pdf', pageCount });
          const { cover, ageTag } = await readTitlePage(pdf);
          if (existing) {
            unchanged++;
            await refreshFromTitlePageQuietly(existing.id, { cover, ageTag });
            continue;
          }
          // Bytes nobody has seen, but a work title that is already on the
          // shelf: the same story, corrected and set again. It replaces the
          // edition standing there instead of becoming a second card the reader
          // cannot tell apart from the first (ADR 40).
          const workTitle = await readWorkTitle(pdf);
          const target = takeSoleCandidate(byWorkTitle, workTitle);
          // The index picked the candidate; `soleWorkTitle` is the condition the
          // write itself checks, inside its own transaction, so a shelf that
          // changed since the snapshot cannot have the wrong book replaced.
          if (target && await replaceBookFile(target.id, {
            fileBlob: file, pageCount, contentHash, workTitle, soleWorkTitle: workTitle,
          })) {
            // Before the refresh below, not after it. The saved Lese-Code names
            // the old edition's hash in its room, while the offer behind it
            // would now hand out the new file — so the code has to go the
            // moment the file is replaced, and not depend on two metadata
            // writes that could fail in between (ADR 40).
            closeSyncForBook(target.id);
            // Counted before the title page is read off, not after: from here
            // the edition is replaced whatever else happens, and the closing
            // line has to say so.
            updated++;
            replacedTitle = target.title;
            await refreshFromTitlePageQuietly(target.id, { cover, ageTag });
            continue;
          }
          // Either no work title to go by, or more than one book could be meant,
          // or the candidate was deleted while its file was being written. All
          // three end the same way they did before any of this existed: as a new
          // book on the shelf, visible in the closing line.
          const title = deriveTitle(file.name);
          await saveBook({
            id: uid(),
            title,
            fileBlob: file,
            // No cover to be made out means this is not a book whose title page
            // we know, and the whole first page stands in for it as it always did.
            thumbBlob: cover ?? await renderThumbnail(pdf, 1, 480),
            pageCount,
            contentHash,
            workTitle,
            tags: ageTag ? [ageTag] : undefined,
          });
          addedTitles.push(title);
        } finally {
          // Release PDF.js document/worker resources on every path (replaced,
          // duplicate, success, or error) to avoid OOM crashes on
          // memory-limited devices. See closePdf() for why it is not
          // pdf.destroy().
          await closePdf(pdf);
        }
      } catch (err) {
        console.error('Fehler beim Import', file.name, err);
        await showAlert({ message: t('library.import.unreadable', { name: file.name }) });
      }
    }
    const summary = importSummary({
      files: files.length, unchanged, updated, added: addedTitles, replacedTitle, unreadable,
    });
    if (summary) this.showStatus(summary, SUMMARY_LINGER_MS);
    else this.clearStatus();
    await this.renderGrid();
    this.scrollToTop();
  }

  cleanupThumbUrls() {
    for (const url of this.thumbUrls) URL.revokeObjectURL(url);
    this.thumbUrls = [];
  }

  destroy() {
    // Runs before the container's innerHTML is replaced (see mount()), so the
    // grid is still on screen and can still be asked where it stands.
    const grid = this.root.querySelector('.library-grid');
    if (grid) lastScrollTop = grid.scrollTop;
    // Invalidate any in-flight renderGrid() run so it bails out instead of
    // creating URLs into a torn-down view after we have cleaned up.
    this.renderId++;
    this.cleanupThumbUrls();
    // Die Drop-Listener hängen am window und überleben den innerHTML-Tausch
    // sonst — samt einer setDropActive(), die ins Leere greift.
    if (this.dropHandlers) {
      for (const [type, handler] of Object.entries(this.dropHandlers)) {
        window.removeEventListener(type, handler);
      }
      this.dropHandlers = null;
    }
  }
}
