/**
 * Creating and editing a field.
 *
 * The part that matters is the preview. Editing an existing field re-runs the
 * server's dry run on every change, so the exact SQL and any data-loss warning
 * are on screen *before* the user commits — and a destructive change needs a
 * second, explicit confirmation rather than a hopeful "are you sure".
 */

import { Component, computed, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Api, ApiFailure } from '../core/api';
import { Toasts } from '../core/toast';
import {
  FIELD_TYPE_LABELS,
  type FieldDef, type FieldPatch, type FieldSpec, type FieldType,
  type FormulaCheck, type PlanView, type TableDef,
} from '../core/models';

/** Types a user can pick. `formula` is here; system-written ones still need choosing. */
const SELECTABLE: FieldType[] = [
  'text', 'longText', 'integer', 'decimal', 'currency', 'date', 'datetime',
  'boolean', 'select', 'multiSelect', 'email', 'url', 'phone', 'autonumber',
  'relation', 'attachment', 'formula',
];

const FORMULA_RESULT_TYPES: FieldType[] = [
  'text', 'integer', 'decimal', 'currency', 'boolean', 'date', 'datetime',
];

@Component({
  selector: 'app-field-dialog',
  imports: [FormsModule],
  styles: `
    .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    .choices { display: flex; flex-direction: column; gap: 6px; }
    .choice-row { display: flex; gap: 6px; }
    textarea.expression { font-family: var(--mono); font-size: 13px; min-height: 80px; }
    .fn-list { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
    .fn { cursor: pointer; }
    .fn:hover { background: var(--accent-soft); color: var(--accent); }
    .preview { margin-top: 16px; border-top: 1px solid var(--border); padding-top: 14px; }
    .preview h3 { margin-bottom: 8px; }
    .stmt { margin-bottom: 6px; }
    .stmt .desc { font-size: 12px; color: var(--text-muted); margin-bottom: 3px; }
  `,
  template: `
    <div class="scrim" (click)="onScrim($event)">
      <div class="dialog wide">
        <header>
          <h2>{{ existing() ? 'Edit field' : 'New field' }}</h2>
          @if (existing(); as field) {
            <div class="mono faint">{{ field.physicalName }}</div>
          }
        </header>

        <div class="grid2">
          <div class="field">
            <label for="fd-label">Name</label>
            <input id="fd-label" [(ngModel)]="label" (ngModelChange)="onChange()" placeholder="e.g. Order Number" />
          </div>

          <div class="field">
            <label for="fd-type">Type</label>
            <select id="fd-type" [ngModel]="type()" (ngModelChange)="onTypeChange($event)">
              @for (t of selectableTypes; track t) {
                <option [value]="t">{{ typeLabels[t] }}</option>
              }
            </select>
          </div>
        </div>

        @if (type() === 'decimal') {
          <div class="grid2">
            <div class="field">
              <label for="fd-precision">Total digits</label>
              <input id="fd-precision" type="number" [(ngModel)]="precision" (ngModelChange)="onChange()" />
            </div>
            <div class="field">
              <label for="fd-scale">Decimal places</label>
              <input id="fd-scale" type="number" [(ngModel)]="scale" (ngModelChange)="onChange()" />
            </div>
          </div>
        }

        @if (type() === 'select' || type() === 'multiSelect') {
          <div class="field">
            <label>Choices</label>
            <div class="choices">
              @for (choice of choices(); track $index) {
                <div class="choice-row">
                  <input [ngModel]="choice" (ngModelChange)="setChoice($index, $event)" />
                  <button class="ghost" type="button" (click)="removeChoice($index)">Remove</button>
                </div>
              }
            </div>
            <button class="small" type="button" style="margin-top: 6px" (click)="addChoice()">Add choice</button>
            <div class="hint">Leaving this empty allows any value.</div>
          </div>
        }

        @if (type() === 'relation') {
          <div class="grid2">
            <div class="field">
              <label for="fd-related">Links to</label>
              <select id="fd-related" [(ngModel)]="relatedTableId" (ngModelChange)="onChange()">
                <option value="">Choose a table…</option>
                @for (t of linkableTables(); track t.id) {
                  <option [value]="t.id">{{ t.label }}</option>
                }
              </select>
            </div>
            <div class="field">
              <label for="fd-ondelete">When the linked record is deleted</label>
              <select id="fd-ondelete" [(ngModel)]="onDelete" (ngModelChange)="onChange()">
                <option value="restrict">Block the delete</option>
                <option value="setNull">Clear this field</option>
                <option value="cascade">Delete this record too</option>
              </select>
            </div>
          </div>
        }

        @if (type() === 'formula') {
          <div class="field">
            <label for="fd-expression">Expression</label>
            <textarea
              id="fd-expression"
              class="expression"
              [class.invalid]="formulaCheck()?.valid === false"
              [(ngModel)]="expression"
              (ngModelChange)="onExpressionChange()"
              placeholder="ROUND({qty} * {unit_price}, 2)"></textarea>

            @if (formulaCheck(); as check) {
              @if (check.valid) {
                <div class="hint">
                  @if (check.dependsOn?.length) {
                    Reads: {{ check.dependsOn?.join(', ') }}
                  } @else {
                    Valid. Reads no other fields.
                  }
                </div>
              } @else {
                <div class="error">{{ check.message }}</div>
              }
            }

            <div class="hint" style="margin-top: 8px">
              Reference a field by name, in braces if it has spaces. Available fields:
              <span class="mono">{{ fieldNames().join(', ') || 'none yet' }}</span>
            </div>

            <div class="fn-list">
              @for (fn of functions(); track fn) {
                <span class="tag fn" (click)="insertFunction(fn)">{{ fn }}</span>
              }
            </div>
          </div>

          <div class="field">
            <label for="fd-result">Result type</label>
            <select id="fd-result" [(ngModel)]="resultType" (ngModelChange)="onChange()">
              @for (t of formulaResultTypes; track t) {
                <option [value]="t">{{ typeLabels[t] }}</option>
              }
            </select>
          </div>
        }

        @if (supportsConstraints()) {
          <div class="row" style="gap: 20px; margin-bottom: 14px">
            <div class="check">
              <input id="fd-required" type="checkbox" [(ngModel)]="required" (ngModelChange)="onChange()" />
              <label for="fd-required">Required</label>
            </div>
            @if (supportsUnique()) {
              <div class="check">
                <input id="fd-unique" type="checkbox" [(ngModel)]="unique" (ngModelChange)="onChange()" />
                <label for="fd-unique">Must be unique</label>
              </div>
            }
          </div>

          <div class="field">
            <label for="fd-default">Default value</label>
            <input
              id="fd-default"
              class="mono"
              [(ngModel)]="defaultValue"
              (ngModelChange)="onChange()"
              placeholder="e.g. 'draft' or 0 or now()" />
            <div class="hint">A literal, quoted if it is text. Expressions are refused.</div>
          </div>
        }

        @if (existing() && plan(); as p) {
          <div class="preview">
            <h3>What this will do</h3>

            @for (warning of p.warnings; track $index) {
              <div class="callout warn" style="margin-bottom: 8px">{{ warning.message }}</div>
            }

            @if (p.statements.length === 0) {
              <div class="muted small-text">Nothing to change.</div>
            } @else {
              @for (statement of p.statements; track $index) {
                <div class="stmt">
                  <div class="desc">
                    {{ statement.description }}
                    @if (statement.destructive) { <span class="tag danger">destructive</span> }
                  </div>
                  <pre class="sql">{{ statement.sql }}</pre>
                </div>
              }
            }
          </div>
        }

        @if (error(); as message) {
          <div class="callout danger" style="margin-top: 14px">{{ message }}</div>
        }

        <footer>
          <button type="button" (click)="cancelled.emit()">Cancel</button>
          @if (plan()?.destructive) {
            <button class="danger" type="button" [disabled]="saving()" (click)="save(true)">
              Yes, apply the destructive change
            </button>
          } @else {
            <button class="primary" type="button" [disabled]="saving() || !canSave()" (click)="save(false)">
              {{ existing() ? 'Save changes' : 'Create field' }}
            </button>
          }
        </footer>
      </div>
    </div>
  `,
})
export class FieldDialog {
  readonly appId = input.required<string>();
  readonly table = input.required<TableDef>();
  readonly allTables = input.required<TableDef[]>();
  /** Absent means create. */
  readonly existing = input<FieldDef | null>(null);

  readonly saved = output<void>();
  readonly cancelled = output<void>();

  private readonly api = inject(Api);
  private readonly toasts = inject(Toasts);

  readonly selectableTypes = SELECTABLE;
  readonly formulaResultTypes = FORMULA_RESULT_TYPES;
  readonly typeLabels = FIELD_TYPE_LABELS;

  readonly label = signal('');
  readonly type = signal<FieldType>('text');
  readonly required = signal(false);
  readonly unique = signal(false);
  readonly defaultValue = signal('');
  readonly choices = signal<string[]>([]);
  readonly precision = signal(18);
  readonly scale = signal(4);
  readonly relatedTableId = signal('');
  readonly onDelete = signal<'restrict' | 'setNull' | 'cascade'>('restrict');
  readonly expression = signal('');
  readonly resultType = signal<FieldType>('decimal');

  readonly saving = signal(false);
  readonly error = signal<string | null>(null);
  readonly plan = signal<PlanView | null>(null);
  readonly formulaCheck = signal<FormulaCheck | null>(null);
  readonly functions = signal<string[]>([]);

  private previewTimer: ReturnType<typeof setTimeout> | undefined;
  private checkTimer: ReturnType<typeof setTimeout> | undefined;

  readonly linkableTables = computed(() => this.allTables());
  readonly fieldNames = computed(() =>
    this.table().fields.filter((f) => f.id !== this.existing()?.id).map((f) => f.physicalName),
  );

  /** Formula and autonumber are written by the system, so those controls are meaningless. */
  readonly supportsConstraints = computed(() => this.type() !== 'formula');
  readonly supportsUnique = computed(
    () => !['multiSelect', 'attachment', 'formula'].includes(this.type()),
  );

  readonly canSave = computed(() => {
    if (this.label().trim() === '') return false;
    if (this.type() === 'relation' && this.relatedTableId() === '') return false;
    if (this.type() === 'formula') {
      return this.expression().trim() !== '' && this.formulaCheck()?.valid !== false;
    }
    return true;
  });

  constructor() {
    void this.api.formulaFunctions().then((fns) => this.functions.set(fns)).catch(() => undefined);

    // Seed from the field being edited, once, on construction — the dialog is
    // recreated per open, so there is nothing to keep in sync afterwards.
    queueMicrotask(() => {
      const field = this.existing();
      if (field === null) return;

      this.label.set(field.label);
      this.type.set(field.type);
      this.required.set(field.required);
      this.unique.set(field.unique);
      this.defaultValue.set(field.defaultValue ?? '');
      this.choices.set([...(field.options.choices ?? [])]);
      this.precision.set(field.options.precision ?? 18);
      this.scale.set(field.options.scale ?? 4);
      this.relatedTableId.set(field.options.relatedTableId ?? '');
      this.onDelete.set(field.options.onDelete ?? 'restrict');
      this.expression.set(field.options.expression ?? '');
      this.resultType.set(field.options.resultType ?? 'decimal');
    });
  }

  onScrim(event: MouseEvent): void {
    if ((event.target as HTMLElement).classList.contains('scrim')) this.cancelled.emit();
  }

  onTypeChange(type: FieldType): void {
    this.type.set(type);
    if (type === 'formula') this.required.set(false);
    this.onChange();
  }

  addChoice(): void { this.choices.update((c) => [...c, '']); }
  setChoice(index: number, value: string): void {
    this.choices.update((c) => c.map((v, i) => (i === index ? value : v)));
    this.onChange();
  }
  removeChoice(index: number): void {
    this.choices.update((c) => c.filter((_, i) => i !== index));
    this.onChange();
  }

  insertFunction(fn: string): void {
    this.expression.update((e) => `${e}${fn}(`);
    this.onExpressionChange();
  }

  onExpressionChange(): void {
    clearTimeout(this.checkTimer);
    this.checkTimer = setTimeout(() => void this.runCheck(), 250);
    this.onChange();
  }

  private async runCheck(): Promise<void> {
    const expression = this.expression().trim();
    if (expression === '') { this.formulaCheck.set(null); return; }

    try {
      this.formulaCheck.set(await this.api.checkFormula(this.appId(), this.table().id, expression));
    } catch {
      this.formulaCheck.set(null);
    }
  }

  /** Debounced, because it hits the server on every keystroke otherwise. */
  onChange(): void {
    this.error.set(null);
    if (this.existing() === null) return;

    clearTimeout(this.previewTimer);
    this.previewTimer = setTimeout(() => void this.refreshPreview(), 300);
  }

  private buildPatch(): FieldPatch {
    const options: FieldSpec['options'] = {};
    const type = this.type();

    if (type === 'select' || type === 'multiSelect') {
      options.choices = this.choices().map((c) => c.trim()).filter((c) => c !== '');
    }
    if (type === 'decimal') {
      options.precision = Number(this.precision());
      options.scale = Number(this.scale());
    }
    if (type === 'relation') {
      options.relatedTableId = this.relatedTableId();
      options.onDelete = this.onDelete();
    }
    if (type === 'formula') {
      options.expression = this.expression().trim();
      options.resultType = this.resultType();
    }

    const trimmedDefault = this.defaultValue().trim();

    return {
      label: this.label().trim(),
      type,
      required: type === 'formula' ? false : this.required(),
      unique: this.supportsUnique() ? this.unique() : false,
      defaultValue: trimmedDefault === '' ? null : trimmedDefault,
      options,
    };
  }

  private async refreshPreview(): Promise<void> {
    const field = this.existing();
    if (field === null || !this.canSave()) return;

    try {
      this.plan.set(await this.api.previewField(this.appId(), this.table().id, field.id, this.buildPatch()));
      this.error.set(null);
    } catch (error) {
      this.plan.set(null);
      this.error.set(error instanceof Error ? error.message : String(error));
    }
  }

  async save(confirm: boolean): Promise<void> {
    this.saving.set(true);
    this.error.set(null);

    try {
      const field = this.existing();
      if (field === null) {
        await this.api.addField(this.appId(), this.table().id, this.buildPatch() as FieldSpec);
        this.toasts.success(`Added "${this.label()}"`);
      } else {
        await this.api.updateField(this.appId(), this.table().id, field.id, this.buildPatch(), confirm);
        this.toasts.success(`Updated "${this.label()}"`);
      }
      this.saved.emit();
    } catch (error) {
      if (error instanceof ApiFailure && error.needsConfirmation) {
        // The server refused because the change destroys data. Fetch the plan
        // so the reason is on screen next to the confirm button.
        await this.refreshPreview();
        this.error.set(error.message);
      } else {
        this.error.set(error instanceof Error ? error.message : String(error));
      }
    } finally {
      this.saving.set(false);
    }
  }
}
