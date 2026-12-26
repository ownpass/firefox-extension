import { html, nothing, type TemplateResult } from 'lit';
import { keyed } from 'lit/directives/keyed.js';
import '@ownpass/design-system';
import '@ownpass/web-core/ui/auth';
import { copyText, setClipboardClearer } from '@ownpass/web-core/ui/clipboard';
import { errorText } from '@ownpass/web-core/ui/common';
import '@ownpass/web-core/ui/generator';
import { itemInput } from '@ownpass/web-core/ui/itemInput';
import { siteIcon } from '@ownpass/web-core/ui/siteIcon';
import { typeIcon } from '@ownpass/web-core/ui/typeIcons';
import { safeUrl, typeById, type ItemField, type ItemType } from '@ownpass/web-core/vault/itemTypes';
import { totpCode } from '@ownpass/web-core/vault/totp';
import { MAX_FOLDER_NAME } from '@ownpass/web-core/vault/folders';
import { matchType, POPULAR } from '@ownpass/web-core/vault/typeHints';
import { LightElement } from '@ownpass/web-core/ui/light';
import { toast } from '@ownpass/web-core/ui/toast';
import '@ownpass/web-core/ui/unlock';
import type { FolderSummary, ItemDetail, ItemList, ItemSummary, PendingSave, SavedLogin, State } from '../messages';
import { ALL_SITES } from '../background/register';
import { permissionPattern, serverOrigin } from '../server';
import { icons } from './icons';
import { renderOffer } from './offer';
import { ask, remoteFlow } from './remote';

setClipboardClearer(() => { void ask({ type: 'copied' }); });

type View = 'vault' | 'item' | 'edit' | 'add' | 'generator' | 'settings' | 'never' | 'server' | 'folder';

/** The address typed last, kept in case the permission question closes the popup. */
const PENDING = 'pendingServer';

export class OpPopup extends LightElement {
    static properties = {
        session: { state: true }, list: { state: true }, search: { state: true }, view: { state: true }, error: { state: true },
        types: { state: true }, newType: { state: true }, typeSearch: { state: true },
        detail: { state: true }, shown: { state: true }, code: { state: true },
        busy: { state: true }, address: { state: true }, pending: { state: true }, offerSave: { state: true }, never: { state: true }, deleting: { state: true }, linking: { state: true }, chosen: { state: true },
        folderId: { state: true }, editing: { state: true },
    };

    declare session: State | null;
    declare list: ItemList | null;
    declare search: string;
    declare view: View;
    declare error: string;
    declare types: ItemType[];
    declare newType: ItemType | null;
    declare typeSearch: string;
    declare detail: ItemDetail | null;
    /** The secret fields the person asked to see. */
    declare shown: Set<string>;
    /** The one-time code of the open item, renewed every second. */
    declare code: string;
    private timer: number | undefined;
    declare busy: boolean;
    declare address: string;
    /** A login seen on a page that could be saved. */
    declare pending: PendingSave | null;
    declare offerSave: boolean;
    declare never: string[];
    declare deleting: boolean;
    /** The person is choosing a saved login to use on this site too, and then confirming it. */
    declare linking: boolean;
    declare chosen: ItemSummary | null;
    /** The folder on screen, null for the whole vault. */
    declare folderId: string | null;
    /** The folder being made or changed. */
    declare editing: { id: string | null; parent: string | null; deleting: boolean } | null;
    private tabId: number | null = null;
    /** Asked once per item while the popup is open. */
    private readonly icons = new Map<string, Promise<string | null>>();

    constructor() {
        super();
        this.session = null;
        this.list = null;
        this.search = '';
        this.view = 'vault';
        this.error = '';
        this.busy = false;
        this.address = '';
        this.pending = null;
        this.offerSave = false;
        this.never = [];
        this.deleting = false;
        this.linking = false;
        this.chosen = null;
        this.folderId = null;
        this.editing = null;
        this.types = [];
        this.newType = null;
        this.typeSearch = '';
        this.detail = null;
        this.shown = new Set();
        this.code = '';
    }

    connectedCallback(): void {
        super.connectedCallback();
        document.documentElement.classList.toggle('window', new URLSearchParams(location.search).has('window'));
        chrome.storage.session.onChanged.addListener(this.sessionChanged);
        void this.start();
    }

    disconnectedCallback(): void {
        chrome.storage.session.onChanged.removeListener(this.sessionChanged);
        super.disconnectedCallback();
    }

    /** The service worker can end the session under any screen, such as after this device was forgotten. */
    private readonly sessionChanged = (changes: Record<string, chrome.storage.StorageChange>): void => {
        if (!changes.tokens || changes.tokens.newValue !== undefined) return;
        this.view = 'vault';
        void this.refreshState();
    };

    protected willUpdate(): void {
        // The folder on screen was deleted, here or on another device.
        if (this.folderId !== null && this.list && !this.folder) this.folderId = null;
    }

    private get folder(): FolderSummary | undefined {
        return this.list?.folders.find((f) => f.id === this.folderId);
    }

    /** Another screen starts at its top, not where the last one was scrolled to. */
    protected updated(changed: Map<string, unknown>): void {
        if (['view', 'newType', 'detail', 'linking', 'chosen', 'folderId'].some((name) => changed.has(name))) this.querySelector('.popup-body')?.scrollTo(0, 0);
    }

    private async start(): Promise<void> {
        await this.guarded(async () => {
            // In a window of its own the popup is told which tab it is for.
            const asked = Number(new URLSearchParams(location.search).get('tab'));
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
            this.tabId = asked || (tab?.id ?? null);
            const stored = await chrome.storage.local.get([PENDING, 'offerSave']);
            this.offerSave = stored.offerSave !== false && await chrome.permissions.contains({ origins: ALL_SITES });
            const pending = typeof stored[PENDING] === 'string' ? stored[PENDING] : '';
            let session = await ask({ type: 'state' });
            // The person allowed the address while the popup was closed: finish what they started.
            if (pending && await chrome.permissions.contains({ origins: [permissionPattern(pending)] })) {
                await chrome.storage.local.remove(PENDING);
                session = await ask({ type: 'setServer', address: pending });
            }
            this.address = session.server ?? pending;
            await this.show(session);
        });
    }

    private async show(session: State): Promise<void> {
        this.session = session;
        this.list = null;
        this.detail = null;
        this.pending = null;
        if (session.status === 'unlocked') await this.load();
        if (session.status === 'unlocked' || session.status === 'locked') this.pending = await ask({ type: 'pending' });
    }

    private async load(): Promise<void> {
        try {
            this.icons.clear();
            this.list = await ask({ type: 'items', tabId: this.tabId });
        } catch (e) {
            // The session may have ended or the vault locked while we asked.
            const session = await ask({ type: 'state' });
            if (session.status !== 'unlocked') this.session = session;
            throw e;
        }
    }

    private async guarded(work: () => Promise<void>): Promise<void> {
        this.error = '';
        this.busy = true;
        try {
            await work();
        } catch (e) {
            this.error = errorText(e);
        } finally {
            this.busy = false;
        }
    }

    private async refreshState(): Promise<void> {
        await this.guarded(async () => this.show(await ask({ type: 'state' })));
    }

    /** A window that was only opened to unlock is done now: the box on the page takes over. */
    private unlocked(): void {
        if (new URLSearchParams(location.search).has('unlock')) window.close();
        else void this.refreshState();
    }

    private act(type: 'lock' | 'logout' | 'cancelLogin'): void {
        void this.guarded(async () => {
            this.view = 'vault';
            await this.show(await ask({ type }));
        });
    }

    private async saveServer(event: Event): Promise<void> {
        event.preventDefault();
        let origin: string;
        try {
            origin = serverOrigin(this.address);
        } catch (e) {
            this.error = errorText(e);

            return;
        }
        // The question has to follow the click at once, so nothing may be awaited before it.
        const granted = chrome.permissions.request({ origins: [permissionPattern(origin)] });
        void chrome.storage.local.set({ [PENDING]: origin });
        await this.guarded(async () => {
            if (!await granted) throw new Error('OwnPass may only talk to your server if you allow it.');
            await chrome.storage.local.remove(PENDING);
            const before = this.session?.server;
            const session = await ask({ type: 'setServer', address: origin });
            if (before && before !== origin) await chrome.permissions.remove({ origins: [permissionPattern(before)] }).catch(() => false);
            this.view = 'vault';
            await this.show(session);
        });
    }

    private toggleOfferSave(): void {
        if (this.offerSave) {
            this.offerSave = false;
            void chrome.storage.local.set({ offerSave: false });

            return;
        }
        // Chrome only asks when the person took the access away. The question has to follow the click at once.
        const granted = chrome.permissions.request({ origins: ALL_SITES });
        void chrome.storage.local.set({ offerSave: true });
        void this.guarded(async () => {
            this.offerSave = await granted;
        });
    }

    private keep(login: SavedLogin, asNew: boolean): void {
        void this.guarded(async () => {
            await ask({ type: 'savePending', ...login, asNew });
            this.pending = null;
            await this.load();
            toast('Login saved');
        });
    }

    private dismiss(never: boolean): void {
        void this.guarded(async () => {
            await ask({ type: 'dismissPending', never });
            this.pending = null;
        });
    }

    private copy(item: ItemSummary, field: 'username' | 'password' | 'code' | 'primary', what: string): void {
        void this.guarded(async () => { await copyText(await ask({ type: 'secret', itemId: item.id, field }), what); });
    }

    private fill(item: ItemSummary): void {
        void this.guarded(async () => {
            if (this.tabId === null) return;
            const result = await ask({ type: 'fill', itemId: item.id, tabId: this.tabId });
            if (result === 'filled') window.close();
            else if (result === 'username-only') toast('Username filled. Open OwnPass again for the password.');
            else this.error = result === 'no-form' ? 'No login form was found on this page. Copy the password instead.' : 'This page is not the website of that item.';
        });
    }

    private trust(accountId: string): void {
        void this.guarded(async () => {
            await ask({ type: 'trustKey', accountId });
            await this.load();
        });
    }

    protected render(): TemplateResult {
        const session = this.session;
        if (!session) return html`<div class="popup-pad">${this.error ? html`<op-notice variant="error">${this.error}</op-notice>` : html`<p class="muted">Opening...</p>`}</div>`;

        const setup = session.status === 'setup';

        return html`<div class="popup">${this.renderTop(session)}<div class="popup-body">${this.renderView(session)}</div>
            ${this.view === 'vault' && session.status === 'unlocked' && !this.pending && !this.linking ? html`<button type="button" class="add" aria-label="Add item" title="Add item" @click=${() => void this.startAdd()}>${icons.add}</button>` : nothing}
            ${setup ? nothing : this.renderTabs()}</div>`;
    }

    private renderView(session: State): TemplateResult {
        if (this.view === 'server' || session.status === 'setup') return this.renderServer(session);
        if (this.view === 'add' && session.status === 'unlocked') return this.renderAdd();
        if ((this.view === 'item' || this.view === 'edit') && this.detail && session.status === 'unlocked') {
            return this.view === 'edit' ? this.renderForm(this.detail.type, this.detail) : this.renderDetail(this.detail);
        }
        if (this.view === 'folder' && this.editing && session.status === 'unlocked') return this.renderFolderForm(this.editing);
        if (this.view === 'generator') return html`<op-generator compact></op-generator>`;

        if (this.view === 'never') return this.renderNever();

        return this.view === 'settings' ? this.renderSettings(session) : this.renderStatus(session);
    }

    private go(view: View): void {
        this.view = view;
        this.linking = false;
        this.chosen = null;
        this.folderId = null;
        this.error = '';
        this.search = '';
        if (view === 'settings') void this.guarded(async () => { this.never = await ask({ type: 'neverList' }); });
    }

    private allowSite(origin: string): void {
        void this.guarded(async () => { this.never = await ask({ type: 'allowSite', origin }); });
    }

    private async startAdd(typeId?: string): Promise<void> {
        await this.guarded(async () => {
            this.types = await ask({ type: 'types' });
            this.newType = (typeId ? typeById(this.types, typeId) : undefined) ?? null;
            this.typeSearch = '';
            this.view = 'add';
        });
    }

    private back(): void {
        if (this.view === 'never') this.go('settings');
        else if (this.view === 'edit') this.view = 'item';
        else if (this.view === 'add' && this.newType) this.newType = null;
        else if (this.view === 'vault') this.folderId = this.folder?.parent ?? null;
        else this.view = 'vault';
        this.search = '';
        this.error = '';
    }

    private async openItem(id: string): Promise<void> {
        await this.guarded(async () => {
            this.detail = await ask({ type: 'item', itemId: id });
            this.shown = new Set();
            this.deleting = false;
            this.code = '';
            this.view = 'item';
            await this.tick();
        });
    }

    private async tick(): Promise<void> {
        const field = this.detail?.type.fields.find((f) => f.otp && this.detail?.fields[f.name]);
        this.code = field ? (await totpCode(this.detail!.fields[field.name]!, Date.now()))?.code ?? '' : '';
        window.clearTimeout(this.timer);
        if (field && this.view === 'item') this.timer = window.setTimeout(() => void this.tick(), 1000);
    }

    private renderDetail(item: ItemDetail): TemplateResult {
        const known = new Set(item.type.fields.map((f) => f.name));
        const fields: ItemField[] = [...item.type.fields, ...Object.keys(item.fields).filter((n) => !known.has(n)).map((name) => ({ name, label: name }))];

        return html`<div class="popup-pad fields">${fields.filter((f) => item.fields[f.name]).map((f) => this.renderValue(f, item.fields[f.name]!))}
            ${this.list?.folders.length ? keyed(item.folder, html`<op-select label="Folder" .options=${this.folderOptions()} .value=${item.folder ?? 'root'}
                @op-change=${(e: CustomEvent<{ value: string }>) => this.move(item, e.detail.value === 'root' ? null : e.detail.value)}></op-select>`) : nothing}
            ${this.error ? html`<op-notice variant="error">${this.error}</op-notice>` : nothing}
            ${item.canEdit ? html`<op-button block variant="quiet" @click=${() => { this.view = 'edit'; this.error = ''; }}>Edit</op-button>` : nothing}
            <op-button block variant="subtle" @click=${() => { this.deleting = true; }}>${item.owner ? 'Delete' : 'Remove'}</op-button>
            ${this.renderDeleting(item)}</div>`;
    }

    private renderDeleting(item: ItemDetail): TemplateResult {
        const close = () => { this.deleting = false; };

        return html`<op-dialog ?open=${this.deleting} heading=${item.owner ? 'Delete this item?' : 'Remove this item?'} @op-close=${close}>
            <p>${item.owner ? `"${item.name}" is deleted for you and for everyone it was shared with. This cannot be undone.`
                : `"${item.name}" disappears from your list. Its owner keeps it.`}</p>
            <op-button slot="actions" variant="quiet" @click=${close}>Cancel</op-button>
            <op-button slot="actions" variant="danger" ?disabled=${this.busy} @click=${() => this.removeItem(item)}>${item.owner ? 'Delete' : 'Remove'}</op-button></op-dialog>`;
    }

    private removeItem(item: ItemDetail): void {
        void this.guarded(async () => {
            // Closed first, so a failure is shown on the item and not behind the question.
            this.deleting = false;
            await ask({ type: 'delete', itemId: item.id, revision: item.revision });
            this.detail = null;
            this.view = 'vault';
            await this.load();
            toast(item.owner ? 'Item deleted' : 'Item removed');
        });
    }

    private move(item: ItemDetail, folder: string | null): void {
        // Shown at once: a drop-down that is redrawn with the old folder does not take the new one afterwards.
        this.detail = { ...item, folder };
        void this.guarded(async () => {
            await ask({ type: 'moveItem', itemId: item.id, folder }).catch((error: unknown) => {
                this.detail = item;
                throw error;
            });
            // Back leads to where the item is now, not to the folder it left.
            if (this.folderId !== null) this.folderId = folder;
            await this.load();
            toast('Item moved');
        });
    }

    /** The choices of a folder drop-down. None is "root", as op-select has no empty value. */
    private folderOptions(without: ReadonlySet<string> = new Set()): { value: string; label: string }[] {
        return [{ value: 'root', label: 'No folder' }, ...(this.list?.folders ?? []).filter((f) => !without.has(f.id)).map((f) => ({ value: f.id, label: f.path }))];
    }

    private editFolder(id: string | null): void {
        this.editing = { id, parent: id === null ? this.folderId : this.folder?.parent ?? null, deleting: false };
        this.view = 'folder';
        this.error = '';
    }

    private saveFolder(event: Event, id: string | null): void {
        event.preventDefault();
        const data = new FormData(event.target as HTMLFormElement);
        const name = String(data.get('name') ?? '');
        const chosen = String(data.get('parent') ?? 'root');
        const parent = chosen === 'root' ? null : chosen;
        void this.guarded(async () => {
            let shown = id;
            if (id === null) shown = await ask({ type: 'createFolder', name, parent });
            else await ask({ type: 'updateFolder', folderId: id, name, parent });
            await this.load();
            this.folderId = shown;
            this.view = 'vault';
            toast('Folder saved');
        });
    }

    private deleteFolder(id: string): void {
        void this.guarded(async () => {
            // Closed first, so a failure is shown on the form and not behind the question.
            this.editing = { ...this.editing!, deleting: false };
            const up = this.folder?.parent ?? null;
            await ask({ type: 'removeFolder', folderId: id });
            this.folderId = up;
            this.view = 'vault';
            await this.load();
            toast('Folder deleted');
        });
    }

    private renderFolderForm(editing: NonNullable<OpPopup['editing']>): TemplateResult {
        const { id, parent, deleting } = editing;
        const folders = this.list?.folders ?? [];
        const name = folders.find((f) => f.id === id)?.name ?? '';
        // A folder cannot go into itself or into what is inside it. The list has each folder before what it holds.
        const without = new Set<string>(id === null ? [] : [id]);
        for (const f of folders) if (f.parent !== null && without.has(f.parent)) without.add(f.id);
        const close = () => { this.editing = { ...editing, deleting: false }; };

        return html`<form class="item-form" @submit=${(e: Event) => this.saveFolder(e, id)}>
            <op-input name="name" label="Name" required maxlength=${MAX_FOLDER_NAME} autofocus .value=${name}></op-input>
            <op-select name="parent" label="Inside" .options=${this.folderOptions(without)} .value=${parent ?? 'root'}></op-select>
            ${this.error ? html`<op-notice variant="error">${this.error}</op-notice>` : nothing}
            <op-button type="submit" block ?disabled=${this.busy}>${this.busy ? 'Saving...' : 'Save folder'}</op-button>
            ${id === null ? nothing : html`<op-button block variant="subtle" @click=${() => { this.editing = { ...editing, deleting: true }; }}>Delete folder</op-button>`}</form>
            ${id === null ? nothing : html`<op-dialog ?open=${deleting} heading="Delete this folder?" @op-close=${close}>
                <p>What is in "${name}" moves up one level. No items are deleted.</p>
                <op-button slot="actions" variant="quiet" @click=${close}>Cancel</op-button>
                <op-button slot="actions" variant="danger" ?disabled=${this.busy} @click=${() => this.deleteFolder(id)}>Delete folder</op-button></op-dialog>`}`;
    }

    private renderFolders(folders: FolderSummary[]): TemplateResult {
        const count = (id: string) => this.list?.items.filter((i) => i.folder === id).length ?? 0;

        return html`<div class="entries">${folders.map((f) => html`<op-entry-card entryId=${f.id} heading=${f.name} detail=${count(f.id) === 1 ? '1 item' : `${count(f.id)} items`}
            @op-select=${() => { this.folderId = f.id; this.error = ''; }}><span slot="icon">${icons.folder}</span></op-entry-card>`)}</div>`;
    }

    private renderNewFolder(): TemplateResult {
        return html`<div class="folder-actions"><op-button variant="subtle" size="small" @click=${() => this.editFolder(null)}>New folder</op-button>
            ${this.folderId === null ? nothing : html`<op-button variant="subtle" size="small" @click=${() => this.editFolder(this.folderId)}>Edit folder</op-button>`}</div>`;
    }

    private renderValue(f: ItemField, value: string): TemplateResult {
        const hidden = f.secret && !f.otp && !this.shown.has(f.name);
        const url = f.type === 'url' ? safeUrl(value) : null;
        const text = f.otp ? this.code || 'No valid setup key' : hidden ? '••••••••' : value;
        const toggle = () => {
            const shown = new Set(this.shown);
            if (!shown.delete(f.name)) shown.add(f.name);
            this.shown = shown;
        };
        const copy = () => void this.guarded(async () => {
            const now = f.otp ? (await totpCode(value, Date.now()))?.code : value;
            if (now) await copyText(now, f.label);
        });

        const content = url ? html`<a href=${url} target="_blank" rel="noreferrer">${value}</a>`
            : f.otp ? html`${text}` : f.secret && f.type !== 'textarea' && !f.otp ? html`<op-password .value=${value} .shown=${!hidden}></op-password>` : text;

        return html`<op-data-row label=${f.label} ?long=${f.type === 'textarea'}><span class="value">
            <op-copyable label=${`Copy ${f.label.toLowerCase()}`} ?mono=${f.secret === true || f.otp === true} @op-copy=${copy}>${f.secret && !f.otp ? html`<span class="masked">${content}</span>` : content}</op-copyable>
            ${f.secret && !f.otp ? html`<button type="button" class="reveal" aria-label=${`${hidden ? 'Show' : 'Hide'} ${f.label.toLowerCase()}`} title=${`${hidden ? 'Show' : 'Hide'} ${f.label.toLowerCase()}`} @click=${toggle}><op-icon name="eye" size="16"></op-icon></button>` : nothing}</span></op-data-row>`;
    }

    private async saveChanges(event: Event, item: ItemDetail): Promise<void> {
        event.preventDefault();
        const data = new FormData(event.target as HTMLFormElement);
        const fields = Object.fromEntries(item.type.fields.map((f) => [f.name, String(data.get(f.name) ?? '').trim()]));
        await this.guarded(async () => {
            const { conflict } = await ask({ type: 'update', itemId: item.id, revision: item.revision, name: String(data.get('title') ?? ''), fields });
            await this.load();
            if (conflict) this.go('vault');
            else await this.openItem(item.id);
            toast(conflict ? 'Someone changed this item first. Your version was saved as a copy.' : 'Item saved');
        });
    }

    private async save(event: Event, type: ItemType): Promise<void> {
        event.preventDefault();
        const data = new FormData(event.target as HTMLFormElement);
        const fields = Object.fromEntries(type.fields.map((f) => [f.name, String(data.get(f.name) ?? '').trim()]));
        const chosen = String(data.get('folder') ?? 'root');
        const folder = chosen === 'root' ? null : chosen;
        await this.guarded(async () => {
            const { filed } = await ask({ type: 'create', itemType: type.id, name: String(data.get('title') ?? ''), fields, folder });
            this.go('vault');
            await this.load();
            this.folderId = filed ? folder : null;
            toast(filed ? 'Item saved' : 'The item is saved, but it could not be put in the folder.');
        });
    }

    private renderAdd(): TemplateResult {
        const type = this.newType;
        if (type) return this.renderForm(type);

        const words = this.typeSearch.toLowerCase().split(/\s+/).filter(Boolean);
        const rank = (t: ItemType) => (POPULAR.indexOf(t.id) + 1) || POPULAR.length + 1;
        const found = this.types.filter((t) => matchType(t, words).matches).sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));

        return html`<div class="popup-search"><op-input type="search" search hide-label label="Search types" placeholder="What do you want to add?" autocomplete="off" autofocus
                @op-input=${(e: CustomEvent<{ value: string }>) => { this.typeSearch = e.detail.value; }}></op-input></div>
            ${found.length ? html`<div class="entries">${found.map((t) => html`<op-entry-card entryId=${t.id} heading=${t.label} @op-select=${() => { this.newType = t; this.error = ''; }}><span slot="icon">${typeIcon(t.id)}</span></op-entry-card>`)}</div>`
                : this.renderNothing('No type matches your search.', 'Try another word, such as website or passport.')}`;
    }

    private renderForm(type: ItemType, item?: ItemDetail): TemplateResult {
        // The page the popup was opened on is the most likely subject of a new login.
        const value = (name: string, kind: string | undefined) => item ? item.fields[name] ?? '' : (kind === 'url' && type.id === 'login' ? this.list?.origin ?? '' : '');

        return html`<form class="item-form" @submit=${(e: Event) => void (item ? this.saveChanges(e, item) : this.save(e, type))}>
            <op-input name="title" label="Name" required maxlength="200" autofocus .value=${item ? item.name : type.id === 'login' ? this.list?.site ?? '' : ''}></op-input>
            ${type.fields.map((f) => itemInput(f, value(f.name, f.type)))}
            ${!item && this.list?.folders.length ? html`<op-select name="folder" label="Folder" .options=${this.folderOptions()} .value=${this.folderId ?? 'root'}></op-select>` : nothing}
            ${this.error ? html`<op-notice variant="error">${this.error}</op-notice>` : nothing}
            <op-button type="submit" block ?disabled=${this.busy}>${this.busy ? 'Saving...' : 'Save item'}</op-button></form>`;
    }

    private renderTop(session: State): TemplateResult {
        const vault = this.view === 'vault' && session.status === 'unlocked';
        const adding = this.view === 'add' && session.status === 'unlocked';
        const open = (this.view === 'item' || this.view === 'edit') && session.status === 'unlocked' ? this.detail : null;
        const inside = vault && !this.pending && !this.linking ? this.folder : undefined;
        const editing = this.view === 'folder' && session.status === 'unlocked' ? this.editing : null;
        const back = adding || open !== null || editing !== null || inside !== undefined || this.view === 'never';
        const title = editing ? (editing.id === null ? 'New folder' : 'Edit folder') : inside ? inside.name : open ? (this.view === 'edit' ? `Edit ${open.type.label.toLowerCase()}` : open.name) : vault ? (this.pending ? (this.pending.update ? 'Update password' : 'Save login') : 'Vault') : adding ? (this.newType ? `New ${this.newType.label.toLowerCase()}` : 'Add item') : this.view === 'settings' ? 'Settings' : this.view === 'generator' ? 'Generator' : this.view === 'never' ? 'Never save for' : 'OwnPass';

        return html`<header class="popup-top">${back ? html`<op-icon-button icon="back" label="Back" @click=${() => this.back()}></op-icon-button>` : html`<img src="/icons/icon-48.png" alt="OwnPass">`}<h2>${title}</h2>
            ${session.status === 'unlocked' ? html`<op-icon-button icon="lock" label="Lock vault" @click=${() => this.act('lock')}></op-icon-button>` : nothing}</header>`;
    }

    private renderTabs(): TemplateResult {
        const current = this.view === 'server' || this.view === 'never' ? 'settings' : ['add', 'item', 'edit', 'folder'].includes(this.view) ? 'vault' : this.view;
        const tab = (view: View, label: string, icon: TemplateResult) => html`<button type="button" aria-current=${current === view ? 'page' : 'false'}
            @click=${() => this.go(view)}><span>${icon}</span>${label}</button>`;

        return html`<nav class="tabs">${tab('vault', 'Vault', icons.vault)}${tab('generator', 'Generator', icons.generator)}${tab('settings', 'Settings', icons.settings)}</nav>`;
    }

    private renderSettings(session: State): TemplateResult {
        return html`<div class="popup-pad settings">
            <div role="list">
                <op-list-row role="listitem" heading="Server" detail=${session.server ? new URL(session.server).host : ''}>
                    <op-button slot="actions" size="small" variant="quiet" @click=${() => this.go('server')}>Change</op-button></op-list-row>
                <op-list-row role="listitem" heading="Offer to save logins" detail="Reads the login forms you send on websites.">
                    <op-checkbox slot="actions" ?checked=${this.offerSave} aria-label="Offer to save logins" @op-change=${() => this.toggleOfferSave()}></op-checkbox></op-list-row>
                ${this.never.length ? html`<op-list-row role="listitem" heading="Never save for" detail=${this.never.length === 1 ? '1 website' : `${this.never.length} websites`}>
                    <op-button slot="actions" size="small" variant="quiet" aria-label="Manage the websites never saved for" @click=${() => this.go('never')}>Manage</op-button></op-list-row>` : nothing}
            </div>
            <op-button block variant="quiet" @click=${() => void chrome.tabs.create({ url: session.server ?? '' })}>Open the web vault</op-button>
            ${session.account && session.status !== 'signedOut' ? html`<div role="list"><op-list-row role="listitem" heading="Signed in as" detail=${session.account.email}>
                <op-button slot="actions" size="small" variant="danger" @click=${() => this.act('logout')}>Log out</op-button></op-list-row></div>` : nothing}
            ${this.error ? html`<op-notice variant="error">${this.error}</op-notice>` : nothing}</div>`;
    }

    /** The websites a login is never offered to be saved for. */
    private renderNever(): TemplateResult {
        const search = this.search.trim().toLowerCase();
        const found = this.never.map((origin) => ({ origin, host: new URL(origin).host })).filter((site) => site.host.includes(search));

        return html`<div class="popup-search"><op-input type="search" search hide-label label="Search websites" placeholder="Search websites" autocomplete="off" autofocus
                @op-input=${(e: CustomEvent<{ value: string }>) => { this.search = e.detail.value; }}></op-input></div>
            ${this.error ? html`<op-notice variant="error">${this.error}</op-notice>` : nothing}
            ${found.length ? html`<div class="popup-pad" role="list">${found.map((site) => html`<op-list-row role="listitem" heading=${site.host}>
                    <op-button slot="actions" size="small" variant="quiet" aria-label=${`Remove ${site.host}`} @click=${() => this.allowSite(site.origin)}>Remove</op-button></op-list-row>`)}</div>`
                : this.renderNothing(this.never.length ? 'No website matches your search.' : 'No websites.', this.never.length ? 'Try another address.' : 'OwnPass offers to save logins everywhere.')}`;
    }

    private renderServer(session: State): TemplateResult {
        return html`<form class="popup-pad form" @submit=${(e: Event) => void this.saveServer(e)}>
            <h1>Your server</h1>
            <p class="muted">The address of the OwnPass web app, for example https://pass.example.com.${session.server ? ' Choosing another one logs you out.' : ''}</p>
            <op-input name="server" label="Server address" inputmode="url" autocomplete="off" required .value=${this.address} @op-input=${(e: CustomEvent<{ value: string }>) => { this.address = e.detail.value; }}></op-input>
            ${this.error ? html`<op-notice variant="error">${this.error}</op-notice>` : nothing}
            <op-button type="submit" block ?disabled=${this.busy}>${this.busy ? 'Working...' : 'Connect'}</op-button></form>`;
    }

    private renderStatus(session: State): TemplateResult {
        const notice = session.notice ? html`<op-notice variant="info">${session.notice}</op-notice>` : nothing;

        if (session.status === 'locked' && session.account) {
            const waiting = this.pending ? html`<op-notice variant="info">Unlock to save your login for ${this.pending.site}.</op-notice>` : nothing;

            return html`${notice}${waiting}<op-unlock .compact=${true} .account=${session.account} .unlock=${async (_: unknown, password: string) => {
                await ask({ type: 'unlock', password });

                return { account: session.account!, vaultKey: new Uint8Array(0), secretKey: new Uint8Array(0) };
            }} .onUnlocked=${() => this.unlocked()} .onLogout=${() => this.act('logout')}></op-unlock>`;
        }
        if (session.status === 'signedOut') {
            return html`${notice}<op-auth .compact=${true} .loginOnly=${true} .resume=${session.step} .newFlow=${remoteFlow} .clientName=${'The Chrome extension'}
                .loadServer=${() => ask({ type: 'serverInfo' })} .onSignedIn=${() => this.unlocked()}></op-auth>
                ${session.step ? html`<op-button block variant="subtle" @click=${() => this.act('cancelLogin')}>Start over</op-button>` : nothing}`;
        }

        return this.renderLogins();
    }

    private renderLogins(): TemplateResult {
        if (this.pending) {
            return renderOffer(this.pending, this.error, this.busy, { save: (login, asNew) => this.keep(login, asNew), password: () => ask({ type: 'pendingPassword' }), dismiss: (never) => this.dismiss(never) });
        }
        const list = this.list;
        const error = this.error ? html`<op-notice variant="error">${this.error}</op-notice>` : nothing;
        if (!list) return html`<div class="popup-pad">${this.error ? error : html`<p class="muted">Decrypting your items.</p>`}</div>`;
        if (this.linking) return this.renderLink(list);
        const words = this.search.toLowerCase().split(/\s+/).filter(Boolean);
        const found = list.items.filter((i) => words.every((w) => `${i.name} ${i.username}`.toLowerCase().includes(w)));
        const here = words.length ? [] : found.filter((i) => i.matches);
        const rest = found.filter((i) => !here.includes(i));
        // A search looks through the whole vault, also from inside a folder.
        const folder = words.length ? undefined : this.folder;
        const inFolder = folder ? list.items.filter((i) => i.folder === folder.id) : [];
        const subfolders = words.length ? [] : list.folders.filter((f) => f.parent === (folder?.id ?? null));

        return html`${list.warnings.length ? html`<op-notice variant="warning">${list.warnings.join(' ')}</op-notice>` : nothing}
            ${list.blocked.map((b) => html`<op-notice variant="warning"><strong>The key of ${b.name} changed.</strong> Items from this account are hidden.
                It was <span class="secret">${b.pinned}</span> and is now <span class="secret">${b.offered}</span>. Ask ${b.name} in person or by phone which one is right.
                <op-button size="small" variant="quiet" @click=${() => this.trust(b.id)}>Trust the new key</op-button></op-notice>`)}
            <div class="popup-search"><op-input type="search" search hide-label label="Search your vault" placeholder="Search your vault" autocomplete="off" autofocus
                @op-input=${(e: CustomEvent<{ value: string }>) => { this.search = e.detail.value; }}></op-input></div>
            ${error}
            ${folder ? html`${folder.path === folder.name ? nothing : html`<p class="nothing-here">${folder.path}</p>`}
                ${subfolders.length ? this.renderFolders(subfolders) : nothing}
                ${inFolder.length ? this.renderList(inFolder) : subfolders.length ? nothing : this.renderNothing('No items in this folder.', 'Add one with the button below, or move one here.')}
                ${this.renderNewFolder()}`
            : html`${words.length === 0 && list.site ? html`<h3>For ${list.site}</h3>${here.length ? this.renderList(here) : html`<p class="nothing-here">No login saved for this site.
                ${list.items.some((i) => i.canAddSite && i.hasPassword) ? html`<button type="button" @click=${() => { this.linking = true; this.search = ''; this.error = ''; }}>Use an existing one</button>` : nothing}</p>`}` : nothing}
            ${subfolders.length ? html`<h3>Folders</h3>${this.renderFolders(subfolders)}${this.renderNewFolder()}` : nothing}
            ${rest.length ? html`<h3>${words.length ? 'Found' : 'Other items'}</h3>${this.renderList(rest)}` : words.length ? this.renderNothing('No item matches your search.', 'Try another name or username.') : nothing}
            ${list.foldersAvailable && !words.length && !subfolders.length ? this.renderNewFolder() : nothing}`}`;
    }

    /** Choosing a login to use on this website too, such as the one of its sign in page. */
    private renderLink(list: ItemList): TemplateResult {
        const item = this.chosen;
        const cancel = () => { this.linking = false; this.chosen = null; this.search = ''; this.error = ''; };
        if (item) {
            return html`<div class="popup-pad form"><op-list-row heading=${item.name} detail=${item.username || 'No username'}><span slot="icon">${this.iconOf(item)}</span></op-list-row>
                <p>Also use this login on <strong>${list.site}</strong>?</p>
                <p class="muted">OwnPass will then fill its password there. Only do this when you know the site belongs to the same owner.</p>
                ${this.error ? html`<op-notice variant="error">${this.error}</op-notice>` : nothing}
                <op-button block ?disabled=${this.busy} @click=${() => this.addSite(item)}>Use it here</op-button>
                <op-button block variant="quiet" @click=${cancel}>Cancel</op-button></div>`;
        }
        const words = this.search.toLowerCase().split(/\s+/).filter(Boolean);
        const found = list.items.filter((i) => i.canAddSite && i.hasPassword && words.every((w) => `${i.name} ${i.username}`.toLowerCase().includes(w)));

        return html`<div class="popup-search"><op-input type="search" search hide-label label="Search your logins" placeholder=${`Which login belongs to ${list.site}?`} autocomplete="off" autofocus
                @op-input=${(e: CustomEvent<{ value: string }>) => { this.search = e.detail.value; }}></op-input></div>
            <div class="entries">${found.map((i) => html`<op-entry-card entryId=${i.id} heading=${i.name} detail=${i.username} @op-select=${() => { this.chosen = i; }}><span slot="icon">${this.iconOf(i)}</span></op-entry-card>`)}</div>
            <div class="popup-search"><op-button block variant="quiet" @click=${cancel}>Cancel</op-button></div>`;
    }

    private addSite(item: ItemSummary): void {
        void this.guarded(async () => {
            if (this.tabId === null) return;
            await ask({ type: 'addSite', itemId: item.id, tabId: this.tabId });
            this.linking = false;
            this.chosen = null;
            this.search = '';
            await this.load();
            toast('Website added');
        });
    }

    private renderNothing(title: string, hint: string): TemplateResult {
        return html`<op-empty heading=${title}>${hint}</op-empty>`;
    }

    private renderList(items: ItemSummary[]): TemplateResult {
        return html`<div class="entries">${items.map((item) => html`<div class="login" data-name=${item.name}>
            <button type="button" class="open" @click=${() => void this.openItem(item.id)}>
                <span class="tile">${this.iconOf(item)}</span><span class="text"><strong>${item.name}</strong><small>${item.username || item.type}</small></span></button>
            ${item.matches ? html`<op-button size="small" data-action="fill" @click=${() => this.fill(item)}>Fill</op-button>` : nothing}
            ${this.renderCopy(item)}</div>`)}</div>`;
    }

    private iconOf(item: ItemSummary): unknown {
        let icon = this.icons.get(item.id);
        if (!icon) {
            icon = ask({ type: 'icon', itemId: item.id }).catch(() => null);
            this.icons.set(item.id, icon);
        }

        return siteIcon(item.typeId, icon);
    }

    /** One button per item: it copies the only value there is, or asks which one in a menu. */
    private renderCopy(item: ItemSummary): TemplateResult | typeof nothing {
        const options: { field: 'username' | 'password' | 'code' | 'primary'; what: string }[] = [];
        if (item.username) options.push({ field: 'username', what: 'Username' });
        if (item.hasPassword) options.push({ field: 'password', what: 'Password' });
        if (item.hasCode) options.push({ field: 'code', what: 'One-time code' });
        if (item.primary) options.push({ field: 'primary', what: item.primary });
        const [first] = options;
        if (!first) return nothing;
        const label = (what: string) => `Copy ${what.toLowerCase()}`;
        if (options.length === 1) {
            return html`<op-icon-button icon="copy" label=${label(first.what)} @click=${() => this.copy(item, first.field, first.what)}></op-icon-button>`;
        }

        return html`<op-menu label=${`Copy from ${item.name}`}>${options.map((o) => html`<button type="button" @click=${() => this.copy(item, o.field, o.what)}>${label(o.what)}</button>`)}</op-menu>`;
    }
}

customElements.define('op-popup', OpPopup);
