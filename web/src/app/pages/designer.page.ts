import { Component, computed, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { Api } from '../core/api';
import { SchemaStore } from '../core/schema-store';
import { Toasts } from '../core/toast';
import { FieldDialog } from './field-dialog';
import { FIELD_TYPE_LABELS, type FieldDef, type TableDef } from '../core/models';

@Component({
  selector: 'app-designer',
  imports: [FormsModule, RouterLink, FieldDialog],
  styles: `
    .page { padding: 20px 24px 60px; max-width: 1100px; }
    .head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 20px; }
    .tables { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 20px; }
    .table-chip {
      padding: 6px 12px; border: 1px solid var(--border); border-radius: 20px;
      background: var(--surface); cursor: pointer; font-size: 13px;
    }
    .table-chip:hover { border-color: var(--border-strong); }
    .table-chip.active { background: var(--accent); border-color: var(--accent); color: #fff; }
    .flags { display: flex; gap: 4px; flex-wrap: wrap; }
    .actions { display: flex; gap: 6px; justify-content: flex-end; }
    .new-table { display: flex; gap: 8px; max-width: 420px; }
  `,
  template: `
    <div class="page">
      <div class="head">
        <div>
          <h1>Schema designer</h1>
          <p class="muted" style="margin: 4px 0 0">
            Every change here runs real DDL against Postgres.
          </p>
        </div>
        @if (selected(); as table) {
          <a class="tag accent" [routerLink]="['/apps', store.appId(), 'data', table.id]">Open data →</a>
        }
      </div>

      <div class="tables">
        @for (table of store.tables(); track table.id) {
          <div class="table-chip" [class.active]="table.id === selected()?.id" (click)="select(table)">
            {{ table.label }}
            <span class="faint mono" style="margin-left: 6px">{{ table.fields.length }}</span>
          </div>
        }
      </div>

      <form class="new-table" style="margin-bottom: 24px" (ngSubmit)="createTable()">
        <input [(ngModel)]="newTableLabel" name="tableLabel" placeholder="New table name" />
        <button class="primary" type="submit" [disabled]="newTableLabel().trim() === '' || busy()">
          Add table
        </button>
      </form>

      @if (selected(); as table) {
        <div class="panel">
          <div class="row between" style="margin-bottom: 14px">
            <div>
              <h2>{{ table.label }}</h2>
              <div class="mono faint">{{ store.app()?.schemaName }}.{{ table.physicalName }}</div>
            </div>
            <div class="row">
              <button class="small" (click)="renameTable(table)">Rename</button>
              <button class="small danger" (click)="deleteTable(table)">Delete table</button>
              <button class="small primary" (click)="openNewField()">Add field</button>
            </div>
          </div>

          @if (table.fields.length === 0) {
            <div class="empty">
              No fields yet. Every table already has its system columns —
              <span class="mono">_id</span>, timestamps and the soft-delete marker.
            </div>
          } @else {
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Type</th>
                    <th>Column</th>
                    <th>Rules</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  @for (field of table.fields; track field.id) {
                    <tr>
                      <td>
                        <strong>{{ field.label }}</strong>
                        @if (field.type === 'formula' && field.options.expression) {
                          <div class="mono faint truncate" style="max-width: 280px">
                            = {{ field.options.expression }}
                          </div>
                        }
                        @if (field.type === 'relation') {
                          <div class="faint small-text">
                            → {{ store.labelFor(field.options.relatedTableId) }}
                          </div>
                        }
                      </td>
                      <td>
                        {{ typeLabels[field.type] }}
                        @if (field.type === 'formula' && field.options.resultType) {
                          <span class="faint small-text">({{ typeLabels[field.options.resultType] }})</span>
                        }
                      </td>
                      <td class="mono faint">{{ field.physicalName }}</td>
                      <td>
                        <div class="flags">
                          @if (field.required) { <span class="tag">required</span> }
                          @if (field.unique) { <span class="tag accent">unique</span> }
                          @if (field.defaultValue) { <span class="tag">default {{ field.defaultValue }}</span> }
                          @if (field.options.choices?.length) {
                            <span class="tag">{{ field.options.choices?.length }} choices</span>
                          }
                        </div>
                      </td>
                      <td>
                        <div class="actions">
                          <button class="small ghost" (click)="openEditField(field)">Edit</button>
                          <button class="small ghost" (click)="deleteField(table, field)">Delete</button>
                        </div>
                      </td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          }
        </div>
      } @else if (store.tables().length > 0) {
        <div class="empty">Pick a table above to design it.</div>
      } @else {
        <div class="empty">This app has no tables yet. Add one to begin.</div>
      }

      @if (dialogOpen()) {
        <app-field-dialog
          [appId]="store.appId()"
          [table]="selected()!"
          [allTables]="store.tables()"
          [existing]="editing()"
          (saved)="onSaved()"
          (cancelled)="closeDialog()" />
      }
    </div>
  `,
})
export class DesignerPage {
  readonly tableId = input<string>();

  readonly store = inject(SchemaStore);
  private readonly api = inject(Api);
  private readonly toasts = inject(Toasts);
  private readonly router = inject(Router);

  readonly typeLabels = FIELD_TYPE_LABELS;
  readonly newTableLabel = signal('');
  readonly busy = signal(false);
  readonly dialogOpen = signal(false);
  readonly editing = signal<FieldDef | null>(null);
  private readonly chosen = signal<string | null>(null);

  /** The route decides which table is open; falling back to the first keeps the page useful. */
  readonly selected = computed(() => {
    const explicit = this.chosen() ?? this.tableId();
    return this.store.table(explicit) ?? this.store.tables()[0];
  });

  select(table: TableDef): void {
    this.chosen.set(table.id);
  }

  async createTable(): Promise<void> {
    const label = this.newTableLabel().trim();
    if (label === '') return;

    this.busy.set(true);
    try {
      const table = await this.api.createTable(this.store.appId(), label);
      this.newTableLabel.set('');
      await this.store.refresh();
      this.chosen.set(table.id);
      this.toasts.success(`Created "${label}"`);
    } catch (error) {
      this.toasts.error(error);
    } finally {
      this.busy.set(false);
    }
  }

  async renameTable(table: TableDef): Promise<void> {
    const label = prompt('Rename table', table.label)?.trim();
    if (!label || label === table.label) return;

    try {
      await this.api.renameTable(this.store.appId(), table.id, { label });
      await this.store.refresh();
      this.toasts.success('Renamed');
    } catch (error) {
      this.toasts.error(error);
    }
  }

  async deleteTable(table: TableDef): Promise<void> {
    if (!confirm(`Delete "${table.label}" and every row in it? This cannot be undone.`)) return;

    try {
      await this.api.deleteTable(this.store.appId(), table.id);
      this.chosen.set(null);
      await this.store.refresh();
      await this.router.navigate(['/apps', this.store.appId(), 'design']);
      this.toasts.success('Table deleted');
    } catch (error) {
      this.toasts.error(error);
    }
  }

  openNewField(): void {
    this.editing.set(null);
    this.dialogOpen.set(true);
  }

  openEditField(field: FieldDef): void {
    this.editing.set(field);
    this.dialogOpen.set(true);
  }

  closeDialog(): void {
    this.dialogOpen.set(false);
    this.editing.set(null);
  }

  async onSaved(): Promise<void> {
    this.closeDialog();
    await this.store.refresh();
  }

  async deleteField(table: TableDef, field: FieldDef): Promise<void> {
    const confirmed = confirm(
      `Delete "${field.label}"?\n\nThis drops the column and every value in it. It cannot be undone.`,
    );
    if (!confirmed) return;

    try {
      await this.api.deleteField(this.store.appId(), table.id, field.id);
      await this.store.refresh();
      this.toasts.success(`Deleted "${field.label}"`);
    } catch (error) {
      this.toasts.error(error);
    }
  }
}
