import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Api } from '../core/api';
import { SchemaStore } from '../core/schema-store';
import { Toasts } from '../core/toast';
import {
  FILTER_OP_LABELS, VALUELESS_OPS,
  type FieldAccess, type Filter, type FilterOp, type RoleDef, type TableDef, type TablePermission,
} from '../core/models';

@Component({
  selector: 'app-roles',
  imports: [FormsModule],
  styles: `
    .page { padding: 20px 24px 60px; max-width: 1000px; }
    .layout { display: grid; grid-template-columns: 220px 1fr; gap: 20px; align-items: start; }
    .role-item {
      display: flex; align-items: center; gap: 8px;
      padding: 7px 10px; border-radius: var(--radius); cursor: pointer; font-size: 13px;
    }
    .role-item:hover { background: var(--surface-2); }
    .role-item.active { background: var(--accent-soft); color: var(--accent); font-weight: 500; }
    .perm-table th.check-col { text-align: center; width: 68px; }
    .perm-table td.check-col { text-align: center; }
    .field-access { display: grid; grid-template-columns: 1fr auto; gap: 8px; align-items: center; padding: 5px 0; }
    .field-access select { width: 120px; }
    .filter-row { display: flex; gap: 6px; align-items: center; margin-bottom: 6px; flex-wrap: wrap; }
    .filter-row select, .filter-row input { width: auto; min-width: 120px; }
    details { margin-top: 10px; }
    summary { cursor: pointer; font-size: 13px; color: var(--text-muted); }
    summary:hover { color: var(--text); }
  `,
  template: `
    <div class="page">
      <h1>Roles &amp; permissions</h1>
      <p class="muted" style="margin: 4px 0 20px">
        A role starts with no access to anything. Fields are the other way round —
        a field is writable unless you say otherwise.
      </p>

      <div class="layout">
        <div class="panel">
          @for (role of roles(); track role.id) {
            <div class="role-item" [class.active]="role.id === selectedId()" (click)="select(role)">
              <span class="grow truncate">{{ role.name }}</span>
            </div>
          } @empty {
            <div class="faint small-text">No roles yet.</div>
          }

          <form class="stack" style="margin-top: 12px; gap: 6px" (ngSubmit)="createRole()">
            <input [(ngModel)]="newRoleName" name="roleName" placeholder="New role" />
            <button class="primary small" type="submit" [disabled]="newRoleName().trim() === ''">
              Add role
            </button>
          </form>
        </div>

        <div>
          @if (selected(); as role) {
            <div class="panel">
              <div class="row between" style="margin-bottom: 14px">
                <h2>{{ role.name }}</h2>
                <button class="small danger" (click)="deleteRole(role)">Delete role</button>
              </div>

              <div class="table-wrap">
                <table class="perm-table">
                  <thead>
                    <tr>
                      <th>Table</th>
                      <th class="check-col">Create</th>
                      <th class="check-col">Read</th>
                      <th class="check-col">Update</th>
                      <th class="check-col">Delete</th>
                    </tr>
                  </thead>
                  <tbody>
                    @for (table of store.tables(); track table.id) {
                      <tr>
                        <td>
                          <strong>{{ table.label }}</strong>
                          @if (permission(table.id); as p) {
                            @if (p.rowFilter.length > 0) {
                              <span class="tag warn" style="margin-left: 6px">
                                {{ p.rowFilter.length }} row rule{{ p.rowFilter.length === 1 ? '' : 's' }}
                              </span>
                            }
                          }
                        </td>
                        @for (action of actions; track action) {
                          <td class="check-col">
                            <input
                              type="checkbox"
                              [ngModel]="can(table.id, action)"
                              (ngModelChange)="setAction(table, action, $event)" />
                          </td>
                        }
                      </tr>
                    } @empty {
                      <tr><td colspan="5"><div class="empty" style="border: none">No tables yet.</div></td></tr>
                    }
                  </tbody>
                </table>
              </div>

              @for (table of store.tables(); track table.id) {
                @if (can(table.id, 'read')) {
                  <details>
                    <summary>{{ table.label }} — field access and row rules</summary>

                    <div style="padding: 12px 4px 4px">
                      <h3 style="margin-bottom: 6px">Fields</h3>
                      @for (field of table.fields; track field.id) {
                        <div class="field-access">
                          <span>{{ field.label }} <span class="mono faint">{{ field.physicalName }}</span></span>
                          <select
                            [ngModel]="access(field.id)"
                            (ngModelChange)="setAccess(field.id, $event)">
                            <option value="write">Read and write</option>
                            <option value="read">Read only</option>
                            <option value="hidden">Hidden</option>
                          </select>
                        </div>
                      } @empty {
                        <div class="faint small-text">No fields.</div>
                      }

                      <h3 style="margin: 16px 0 6px">Rows this role may see</h3>
                      @for (filter of rowFilterFor(table.id); track $index) {
                        <div class="filter-row">
                          <select [ngModel]="filter.field" (ngModelChange)="patchRowFilter(table, $index, { field: $event })">
                            @for (f of table.fields; track f.id) {
                              <option [value]="f.physicalName">{{ f.label }}</option>
                            }
                            <option value="_created_by">Created by</option>
                          </select>

                          <select [ngModel]="filter.op" (ngModelChange)="patchRowFilter(table, $index, { op: $event })">
                            @for (op of operators; track op) {
                              <option [value]="op">{{ opLabels[op] }}</option>
                            }
                          </select>

                          @if (!valuelessOps.includes(filter.op)) {
                            <input
                              [ngModel]="filter.value ?? ''"
                              (ngModelChange)="patchRowFilter(table, $index, { value: $event })" />
                          }

                          <button class="small ghost" (click)="removeRowFilter(table, $index)">Remove</button>
                        </div>
                      } @empty {
                        <div class="faint small-text">No restriction — this role sees every row.</div>
                      }

                      <button class="small" style="margin-top: 6px" (click)="addRowFilter(table)">
                        Add row rule
                      </button>
                    </div>
                  </details>
                }
              }
            </div>
          } @else {
            <div class="empty">Pick a role, or create one.</div>
          }
        </div>
      </div>
    </div>
  `,
})
export class RolesPage {
  readonly store = inject(SchemaStore);
  private readonly api = inject(Api);
  private readonly toasts = inject(Toasts);

  readonly opLabels = FILTER_OP_LABELS;
  readonly valuelessOps = VALUELESS_OPS;
  readonly operators = Object.keys(FILTER_OP_LABELS) as FilterOp[];
  readonly actions = ['create', 'read', 'update', 'delete'] as const;

  readonly roles = this.store.roles;
  readonly selectedId = signal<string | null>(null);
  readonly newRoleName = signal('');
  readonly permissions = signal<TablePermission[]>([]);
  readonly fieldAccess = signal<Map<string, FieldAccess>>(new Map());

  readonly selected = computed(() => this.roles().find((r) => r.id === this.selectedId()) ?? null);

  constructor() {
    void this.loadRoles();
  }

  private async loadRoles(): Promise<void> {
    await this.store.loadRoles();
    const first = this.roles()[0];
    if (this.selectedId() === null && first !== undefined) await this.select(first);
  }

  async select(role: RoleDef): Promise<void> {
    this.selectedId.set(role.id);
    try {
      const detail = await this.api.rolePermissions(this.store.appId(), role.id);
      this.permissions.set(detail.tables);
      this.fieldAccess.set(new Map(detail.fields.map((f) => [f.fieldId, f.access])));
    } catch (error) {
      this.toasts.error(error);
    }
  }

  async createRole(): Promise<void> {
    const name = this.newRoleName().trim();
    if (name === '') return;

    try {
      const role = await this.api.createRole(this.store.appId(), name);
      this.newRoleName.set('');
      await this.loadRoles();
      await this.select(role);
      this.toasts.success(`Created role "${name}"`);
    } catch (error) {
      this.toasts.error(error);
    }
  }

  async deleteRole(role: RoleDef): Promise<void> {
    if (!confirm(`Delete the role "${role.name}"?`)) return;

    try {
      await this.api.deleteRole(this.store.appId(), role.id);
      this.selectedId.set(null);
      this.permissions.set([]);
      await this.store.loadRoles();
      this.toasts.success('Role deleted');
    } catch (error) {
      this.toasts.error(error);
    }
  }

  permission(tableId: string): TablePermission | undefined {
    return this.permissions().find((p) => p.tableId === tableId);
  }

  /** Absent means denied, which is the whole point of the table-level default. */
  private current(tableId: string): Omit<TablePermission, 'tableId'> {
    const found = this.permission(tableId);
    return {
      canCreate: found?.canCreate ?? false,
      canRead: found?.canRead ?? false,
      canUpdate: found?.canUpdate ?? false,
      canDelete: found?.canDelete ?? false,
      rowFilter: found?.rowFilter ?? [],
    };
  }

  can(tableId: string, action: (typeof this.actions)[number]): boolean {
    const p = this.current(tableId);
    return action === 'create' ? p.canCreate
      : action === 'read' ? p.canRead
      : action === 'update' ? p.canUpdate
      : p.canDelete;
  }

  rowFilterFor(tableId: string): Filter[] {
    return this.current(tableId).rowFilter;
  }

  private async persist(table: TableDef, next: Omit<TablePermission, 'tableId'>): Promise<void> {
    const role = this.selected();
    if (role === null) return;

    try {
      const saved = await this.api.setTablePermission(this.store.appId(), role.id, table.id, next);
      this.permissions.update((list) => [
        ...list.filter((p) => p.tableId !== table.id),
        saved,
      ]);
    } catch (error) {
      this.toasts.error(error);
      await this.select(role);
    }
  }

  setAction(table: TableDef, action: (typeof this.actions)[number], value: boolean): void {
    const next = { ...this.current(table.id) };
    if (action === 'create') next.canCreate = value;
    if (action === 'read') next.canRead = value;
    if (action === 'update') next.canUpdate = value;
    if (action === 'delete') next.canDelete = value;
    void this.persist(table, next);
  }

  addRowFilter(table: TableDef): void {
    const first = table.fields[0];
    if (first === undefined) return;
    const next = this.current(table.id);
    void this.persist(table, {
      ...next,
      rowFilter: [...next.rowFilter, { field: first.physicalName, op: 'eq', value: '' }],
    });
  }

  patchRowFilter(table: TableDef, index: number, patch: Partial<Filter>): void {
    const next = this.current(table.id);
    void this.persist(table, {
      ...next,
      rowFilter: next.rowFilter.map((f, i) => (i === index ? { ...f, ...patch } : f)),
    });
  }

  removeRowFilter(table: TableDef, index: number): void {
    const next = this.current(table.id);
    void this.persist(table, {
      ...next,
      rowFilter: next.rowFilter.filter((_, i) => i !== index),
    });
  }

  access(fieldId: string): FieldAccess {
    return this.fieldAccess().get(fieldId) ?? 'write';
  }

  async setAccess(fieldId: string, access: FieldAccess): Promise<void> {
    const role = this.selected();
    if (role === null) return;

    try {
      await this.api.setFieldAccess(this.store.appId(), role.id, fieldId, access);
      this.fieldAccess.update((map) => new Map(map).set(fieldId, access));
    } catch (error) {
      this.toasts.error(error);
    }
  }
}
