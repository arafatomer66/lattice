/**
 * The auto-generated form.
 *
 * There is no per-table form definition anywhere: the inputs are derived from
 * the field types, and the errors come back keyed by physical name so they can
 * be painted onto the control that caused them. Adding a field to a table adds
 * a row to this form with no code change.
 */

import { Component, computed, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Api, ApiFailure } from '../core/api';
import { Toasts } from '../core/toast';
import {
  READ_ONLY_TYPES,
  type FieldDef, type RecordView, type TableDef,
} from '../core/models';

/** A related row rendered for a picker: its id and something human to show. */
interface RelatedOption {
  id: string;
  label: string;
}

@Component({
  selector: 'app-record-dialog',
  imports: [FormsModule],
  styles: `
    .multi { display: flex; flex-wrap: wrap; gap: 6px; }
    .multi .opt { cursor: pointer; user-select: none; }
    .multi .opt.on { background: var(--accent-soft); color: var(--accent); }
    .computed { background: var(--surface-2); border-style: dashed; }
    .meta { font-size: 12px; color: var(--text-faint); margin-top: 16px; border-top: 1px solid var(--border); padding-top: 10px; }
  `,
  template: `
    <div class="scrim" (click)="onScrim($event)">
      <div class="dialog">
        <header>
          <h2>{{ existing() ? 'Edit' : 'New' }} {{ singular() }}</h2>
        </header>

        @if (formError(); as message) {
          <div class="callout danger" style="margin-bottom: 14px">{{ message }}</div>
        }

        @for (field of table().fields; track field.id) {
          <div class="field">
            <label [for]="'rf-' + field.physicalName">
              {{ field.label }}
              @if (field.required) { <span style="color: var(--danger)">*</span> }
              @if (isComputed(field)) { <span class="tag">computed</span> }
            </label>

            @switch (inputKind(field)) {
              @case ('computed') {
                <input
                  [id]="'rf-' + field.physicalName"
                  class="computed"
                  disabled
                  [value]="display(field)" />
              }
              @case ('boolean') {
                <div class="check">
                  <input
                    [id]="'rf-' + field.physicalName"
                    type="checkbox"
                    [ngModel]="value(field) === true"
                    (ngModelChange)="set(field, $event)" />
                  <label [for]="'rf-' + field.physicalName">Yes</label>
                </div>
              }
              @case ('longText') {
                <textarea
                  [id]="'rf-' + field.physicalName"
                  [class.invalid]="errorFor(field)"
                  [ngModel]="value(field) ?? ''"
                  (ngModelChange)="set(field, $event)"></textarea>
              }
              @case ('select') {
                <select
                  [id]="'rf-' + field.physicalName"
                  [class.invalid]="errorFor(field)"
                  [ngModel]="value(field) ?? ''"
                  (ngModelChange)="set(field, $event === '' ? null : $event)">
                  <option value="">—</option>
                  @for (choice of field.options.choices ?? []; track choice) {
                    <option [value]="choice">{{ choice }}</option>
                  }
                </select>
              }
              @case ('multiSelect') {
                <div class="multi">
                  @for (choice of field.options.choices ?? []; track choice) {
                    <span
                      class="tag opt"
                      [class.on]="hasChoice(field, choice)"
                      (click)="toggleChoice(field, choice)">{{ choice }}</span>
                  } @empty {
                    <span class="faint small-text">No choices configured.</span>
                  }
                </div>
              }
              @case ('relation') {
                <select
                  [id]="'rf-' + field.physicalName"
                  [class.invalid]="errorFor(field)"
                  [ngModel]="value(field) ?? ''"
                  (ngModelChange)="set(field, $event === '' ? null : $event)">
                  <option value="">—</option>
                  @for (option of relatedOptions()[field.physicalName] ?? []; track option.id) {
                    <option [value]="option.id">{{ option.label }}</option>
                  }
                </select>
              }
              @case ('attachment') {
                <textarea
                  [id]="'rf-' + field.physicalName"
                  class="mono"
                  [class.invalid]="errorFor(field)"
                  [ngModel]="jsonValue(field)"
                  (ngModelChange)="setJson(field, $event)"
                  placeholder='{"name": "invoice.pdf", "url": "…"}'></textarea>
                <div class="hint">Attachment metadata as JSON. File storage is not built yet.</div>
              }
              @default {
                <input
                  [id]="'rf-' + field.physicalName"
                  [type]="htmlType(field)"
                  [class.invalid]="errorFor(field)"
                  [ngModel]="value(field) ?? ''"
                  (ngModelChange)="set(field, $event === '' ? null : $event)" />
              }
            }

            @if (errorFor(field); as message) {
              <div class="error">{{ field.label }} {{ message }}</div>
            }
          </div>
        }

        @if (existing(); as record) {
          <div class="meta">
            Created {{ record.createdAt }} · Updated {{ record.updatedAt }}
            <div class="mono">{{ record.id }}</div>
          </div>
        }

        <footer>
          <button type="button" (click)="cancelled.emit()">Cancel</button>
          <button class="primary" type="button" [disabled]="saving()" (click)="save()">
            {{ existing() ? 'Save' : 'Create' }}
          </button>
        </footer>
      </div>
    </div>
  `,
})
export class RecordDialog {
  readonly appId = input.required<string>();
  readonly table = input.required<TableDef>();
  readonly allTables = input.required<TableDef[]>();
  readonly existing = input<RecordView | null>(null);

  readonly saved = output<void>();
  readonly cancelled = output<void>();

  private readonly api = inject(Api);
  private readonly toasts = inject(Toasts);

  private readonly draft = signal<Record<string, unknown>>({});
  private readonly touched = signal<Set<string>>(new Set());
  readonly errors = signal<Map<string, string>>(new Map());
  readonly formError = signal<string | null>(null);
  readonly saving = signal(false);
  readonly relatedOptions = signal<Record<string, RelatedOption[]>>({});

  readonly singular = computed(() => this.table().label.replace(/s$/i, '').toLowerCase() || 'record');

  constructor() {
    queueMicrotask(() => {
      const record = this.existing();
      this.draft.set(record === null ? {} : { ...record.fields });
      void this.loadRelated();
    });
  }

  private async loadRelated(): Promise<void> {
    const relations = this.table().fields.filter((f) => f.type === 'relation');
    const loaded: Record<string, RelatedOption[]> = {};

    for (const field of relations) {
      const target = this.allTables().find((t) => t.id === field.options.relatedTableId);
      if (target === undefined) continue;

      try {
        const result = await this.api.listRecords(this.appId(), target.id, { limit: 200 });
        // Label with the first text-ish field, falling back to the id — good
        // enough for a picker, and it needs no per-table configuration.
        const labelField = target.fields.find((f) =>
          ['text', 'email', 'phone', 'url', 'select'].includes(f.type),
        );
        loaded[field.physicalName] = result.records.map((r) => ({
          id: r.id,
          label: labelField ? String(r.fields[labelField.physicalName] ?? r.id) : r.id,
        }));
      } catch {
        loaded[field.physicalName] = [];
      }
    }

    this.relatedOptions.set(loaded);
  }

  onScrim(event: MouseEvent): void {
    if ((event.target as HTMLElement).classList.contains('scrim')) this.cancelled.emit();
  }

  isComputed(field: FieldDef): boolean {
    return READ_ONLY_TYPES.includes(field.type);
  }

  inputKind(field: FieldDef): string {
    if (this.isComputed(field)) return 'computed';
    return field.type;
  }

  htmlType(field: FieldDef): string {
    switch (field.type) {
      case 'integer': case 'decimal': case 'currency': return 'number';
      case 'date': return 'date';
      case 'datetime': return 'datetime-local';
      case 'email': return 'email';
      case 'url': return 'url';
      case 'phone': return 'tel';
      default: return 'text';
    }
  }

  value(field: FieldDef): unknown {
    const raw = this.draft()[field.physicalName];
    if (field.type === 'datetime' && typeof raw === 'string') return raw.slice(0, 16);
    return raw ?? null;
  }

  display(field: FieldDef): string {
    const raw = this.draft()[field.physicalName];
    return raw == null ? '' : String(raw);
  }

  jsonValue(field: FieldDef): string {
    const raw = this.draft()[field.physicalName];
    if (raw == null) return '';
    return typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
  }

  set(field: FieldDef, value: unknown): void {
    this.draft.update((d) => ({ ...d, [field.physicalName]: value }));
    this.touched.update((t) => new Set(t).add(field.physicalName));
    this.errors.update((e) => {
      const next = new Map(e);
      next.delete(field.physicalName);
      return next;
    });
  }

  setJson(field: FieldDef, text: string): void {
    if (text.trim() === '') { this.set(field, null); return; }
    try {
      this.set(field, JSON.parse(text));
    } catch {
      // Keep the raw text so the user can finish typing; the server rejects it
      // on save if it is still not JSON.
      this.set(field, text);
    }
  }

  hasChoice(field: FieldDef, choice: string): boolean {
    const current = this.draft()[field.physicalName];
    return Array.isArray(current) && current.includes(choice);
  }

  toggleChoice(field: FieldDef, choice: string): void {
    const current = this.draft()[field.physicalName];
    const list = Array.isArray(current) ? [...(current as string[])] : [];
    const index = list.indexOf(choice);
    if (index === -1) list.push(choice);
    else list.splice(index, 1);
    this.set(field, list.length === 0 ? null : list);
  }

  errorFor(field: FieldDef): string | undefined {
    return this.errors().get(field.physicalName);
  }

  /**
   * On create, send everything the user could set. On edit, send only what they
   * actually touched, so a PATCH stays a patch and cannot clobber a field
   * another tab changed.
   */
  private payload(): Record<string, unknown> {
    const draft = this.draft();
    const writable = this.table().fields.filter((f) => !this.isComputed(f));

    if (this.existing() === null) {
      return Object.fromEntries(
        writable
          .filter((f) => draft[f.physicalName] !== undefined && draft[f.physicalName] !== null)
          .map((f) => [f.physicalName, draft[f.physicalName]]),
      );
    }

    const touched = this.touched();
    return Object.fromEntries(
      writable
        .filter((f) => touched.has(f.physicalName))
        .map((f) => [f.physicalName, draft[f.physicalName]]),
    );
  }

  async save(): Promise<void> {
    this.saving.set(true);
    this.formError.set(null);
    this.errors.set(new Map());

    try {
      const record = this.existing();
      if (record === null) {
        await this.api.createRecord(this.appId(), this.table().id, this.payload());
        this.toasts.success('Record created');
      } else {
        await this.api.updateRecord(this.appId(), this.table().id, record.id, this.payload());
        this.toasts.success('Record saved');
      }
      this.saved.emit();
    } catch (error) {
      if (error instanceof ApiFailure) {
        const fieldErrors = error.fieldErrors;
        this.errors.set(fieldErrors);
        // Anything not attributable to a control still has to be visible.
        if (fieldErrors.size === 0) this.formError.set(error.message);
      } else {
        this.formError.set(error instanceof Error ? error.message : String(error));
      }
    } finally {
      this.saving.set(false);
    }
  }
}
