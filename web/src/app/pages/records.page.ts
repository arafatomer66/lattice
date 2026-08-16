import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { Api } from '../core/api';
import { SchemaStore } from '../core/schema-store';
import { Toasts } from '../core/toast';
import { RecordDialog } from './record-dialog';
import {
  FILTER_OP_LABELS, VALUELESS_OPS,
  type FieldDef, type Filter, type FilterOp, type RecordView, type Sort,
} from '../core/models';

const PAGE_SIZE = 25;

@Component({
  selector: 'app-records',
  imports: [FormsModule, RouterLink, RecordDialog],
  styles: `
    .page { padding: 20px 24px 60px; }
    .head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 16px; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
    .toolbar input[type='search'] { width: 220px; }
    .filter-row { display: flex; gap: 6px; align-items: center; margin-bottom: 6px; flex-wrap: wrap; }
    .filter-row select, .filter-row input { width: auto; min-width: 130px; }
    .cell-bool { font-size: 15px; }
    .pager { display: flex; align-items: center; gap: 12px; margin-top: 12px; }
    .sort-mark { color: var(--accent); }
    td.actions { text-align: right; white-space: nowrap; }
  `,
  template: `
    @if (table(); as t) {
      <div class="page">
        <div class="head">
          <div>
            <h1>{{ t.label }}</h1>
            <div class="mono faint">{{ store.app()?.schemaName }}.{{ t.physicalName }}</div>
          </div>
          <div class="row">
            <a class="tag" [routerLink]="['/apps', store.appId(), 'design', t.id]">Design →</a>
            <button class="primary" (click)="openNew()" [disabled]="t.fields.length === 0">New record</button>
          </div>
        </div>

        <div class="toolbar">
          <input
            type="search"
            placeholder="Search…"
            [ngModel]="search()"
            (ngModelChange)="onSearch($event)" />

          <button class="small" (click)="addFilter()" [disabled]="t.fields.length === 0">Add filter</button>

          <div class="check">
            <input id="show-deleted" type="checkbox" [ngModel]="includeDeleted()" (ngModelChange)="setDeleted($event)" />
            <label for="show-deleted">Show deleted</label>
          </div>

          <span class="grow"></span>
          @if (loading()) { <span class="spinner"></span> }
          <span class="muted small-text">{{ total() }} record{{ total() === 1 ? '' : 's' }}</span>
        </div>

        @for (filter of filters(); track $index) {
          <div class="filter-row">
            <select [ngModel]="filter.field" (ngModelChange)="setFilterField($index, $event)">
              @for (field of t.fields; track field.id) {
                <option [value]="field.physicalName">{{ field.label }}</option>
              }
            </select>

            <select [ngModel]="filter.op" (ngModelChange)="setFilterOp($index, $event)">
              @for (op of operators(); track op) {
                <option [value]="op">{{ opLabels[op] }}</option>
              }
            </select>

            @if (!valuelessOps.includes(filter.op)) {
              <input
                [ngModel]="filter.value ?? ''"
                (ngModelChange)="setFilterValue($index, $event)"
                placeholder="value" />
            }

            <button class="small ghost" (click)="removeFilter($index)">Remove</button>
          </div>
        }

        @if (t.fields.length === 0) {
          <div class="empty">
            This table has no fields yet.
            <a [routerLink]="['/apps', store.appId(), 'design', t.id]">Design it first.</a>
          </div>
        } @else {
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  @for (field of t.fields; track field.id) {
                    <th class="sortable" (click)="toggleSort(field)">
                      {{ field.label }}
                      @if (sortFor(field); as direction) {
                        <span class="sort-mark">{{ direction === 'asc' ? '↑' : '↓' }}</span>
                      }
                    </th>
                  }
                  <th></th>
                </tr>
              </thead>
              <tbody>
                @for (record of records(); track record.id) {
                  <tr [class.deleted]="record.deletedAt !== null">
                    @for (field of t.fields; track field.id) {
                      <td>{{ cell(record, field) }}</td>
                    }
                    <td class="actions">
                      @if (record.deletedAt === null) {
                        <button class="small ghost" (click)="openEdit(record)">Edit</button>
                        <button class="small ghost" (click)="remove(record)">Delete</button>
                      } @else {
                        <span class="tag danger">deleted</span>
                        <button class="small ghost" (click)="restore(record)">Restore</button>
                      }
                    </td>
                  </tr>
                } @empty {
                  <tr>
                    <td [attr.colspan]="t.fields.length + 1">
                      <div class="empty" style="border: none">
                        @if (hasQuery()) { Nothing matches those filters. }
                        @else { No records yet. }
                      </div>
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>

          <div class="pager">
            <button class="small" [disabled]="offset() === 0" (click)="page(-1)">Previous</button>
            <span class="muted small-text">
              {{ rangeStart() }}–{{ rangeEnd() }} of {{ total() }}
            </span>
            <button class="small" [disabled]="rangeEnd() >= total()" (click)="page(1)">Next</button>
          </div>
        }

        @if (dialogOpen()) {
          <app-record-dialog
            [appId]="store.appId()"
            [table]="t"
            [allTables]="store.tables()"
            [existing]="editing()"
            (saved)="onSaved()"
            (cancelled)="closeDialog()" />
        }
      </div>
    } @else {
      <div class="page"><div class="empty">That table is not in this app.</div></div>
    }
  `,
})
export class RecordsPage {
  readonly tableId = input.required<string>();

  readonly store = inject(SchemaStore);
  private readonly api = inject(Api);
  private readonly toasts = inject(Toasts);

  readonly opLabels = FILTER_OP_LABELS;
  readonly valuelessOps = VALUELESS_OPS;

  readonly records = signal<RecordView[]>([]);
  readonly total = signal(0);
  readonly offset = signal(0);
  readonly loading = signal(false);
  readonly search = signal('');
  readonly includeDeleted = signal(false);
  readonly filters = signal<Filter[]>([]);
  readonly sort = signal<Sort[]>([]);
  readonly dialogOpen = signal(false);
  readonly editing = signal<RecordView | null>(null);

  private searchTimer: ReturnType<typeof setTimeout> | undefined;

  readonly table = computed(() => this.store.table(this.tableId()));
  readonly hasQuery = computed(() => this.search() !== '' || this.filters().length > 0);
  readonly rangeStart = computed(() => (this.total() === 0 ? 0 : this.offset() + 1));
  readonly rangeEnd = computed(() => Math.min(this.offset() + PAGE_SIZE, this.total()));

  readonly operators = computed(() => Object.keys(FILTER_OP_LABELS) as FilterOp[]);

  constructor() {
    // Re-runs whenever the route table changes or the shell reloads the schema,
    // which is also what makes switching role refresh the rows.
    effect(() => {
      this.tableId();
      this.store.tables();
      this.offset.set(0);
      void this.load();
    });
  }

  private async load(): Promise<void> {
    const table = this.table();
    if (table === undefined) return;

    this.loading.set(true);
    try {
      const result = await this.api.listRecords(this.store.appId(), table.id, {
        filters: this.filters().filter((f) => this.isUsable(f)),
        sort: this.sort(),
        limit: PAGE_SIZE,
        offset: this.offset(),
        search: this.search(),
        includeDeleted: this.includeDeleted(),
      });
      this.records.set(result.records);
      this.total.set(result.total);
    } catch (error) {
      this.records.set([]);
      this.total.set(0);
      this.toasts.error(error);
    } finally {
      this.loading.set(false);
    }
  }

  /** A half-filled filter row should not be sent, or every keystroke 422s. */
  private isUsable(filter: Filter): boolean {
    if (VALUELESS_OPS.includes(filter.op)) return true;
    return filter.value !== undefined && filter.value !== null && filter.value !== '';
  }

  cell(record: RecordView, field: FieldDef): string {
    const value = record.fields[field.physicalName];
    if (value === null || value === undefined) return '—';
    if (field.type === 'boolean') return value === true ? '✓' : '✗';
    if (Array.isArray(value)) return value.join(', ');
    if (field.type === 'relation') return String(value).slice(0, 8);
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
  }

  onSearch(term: string): void {
    this.search.set(term);
    clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => { this.offset.set(0); void this.load(); }, 250);
  }

  setDeleted(value: boolean): void {
    this.includeDeleted.set(value);
    this.offset.set(0);
    void this.load();
  }

  addFilter(): void {
    const first = this.table()?.fields[0];
    if (first === undefined) return;
    this.filters.update((f) => [...f, { field: first.physicalName, op: 'eq', value: '' }]);
  }

  removeFilter(index: number): void {
    this.filters.update((f) => f.filter((_, i) => i !== index));
    this.offset.set(0);
    void this.load();
  }

  private patchFilter(index: number, patch: Partial<Filter>): void {
    this.filters.update((f) => f.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)));
    this.offset.set(0);
    void this.load();
  }

  setFilterField(index: number, field: string): void { this.patchFilter(index, { field }); }
  setFilterOp(index: number, op: FilterOp): void { this.patchFilter(index, { op }); }
  setFilterValue(index: number, value: string): void { this.patchFilter(index, { value }); }

  sortFor(field: FieldDef): 'asc' | 'desc' | undefined {
    return this.sort().find((s) => s.field === field.physicalName)?.direction;
  }

  /** One sort column, cycling ascending → descending → none. */
  toggleSort(field: FieldDef): void {
    const current = this.sortFor(field);
    this.sort.set(
      current === undefined ? [{ field: field.physicalName, direction: 'asc' }]
      : current === 'asc' ? [{ field: field.physicalName, direction: 'desc' }]
      : [],
    );
    void this.load();
  }

  page(direction: number): void {
    this.offset.update((o) => Math.max(0, o + direction * PAGE_SIZE));
    void this.load();
  }

  openNew(): void { this.editing.set(null); this.dialogOpen.set(true); }
  openEdit(record: RecordView): void { this.editing.set(record); this.dialogOpen.set(true); }
  closeDialog(): void { this.dialogOpen.set(false); this.editing.set(null); }

  async onSaved(): Promise<void> {
    this.closeDialog();
    await this.load();
  }

  async remove(record: RecordView): Promise<void> {
    const table = this.table();
    if (table === undefined) return;

    try {
      await this.api.deleteRecord(this.store.appId(), table.id, record.id);
      this.toasts.success('Deleted. Tick "Show deleted" to restore it.');
      await this.load();
    } catch (error) {
      this.toasts.error(error);
    }
  }

  async restore(record: RecordView): Promise<void> {
    const table = this.table();
    if (table === undefined) return;

    try {
      await this.api.restoreRecord(this.store.appId(), table.id, record.id);
      this.toasts.success('Restored');
      await this.load();
    } catch (error) {
      this.toasts.error(error);
    }
  }
}
