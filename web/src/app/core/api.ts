/**
 * The typed client for the whole API.
 *
 * One service rather than one per resource: the API is a single coherent
 * surface, and splitting it would mean four files that all import the same
 * error handling.
 */

import { Injectable, inject, signal } from '@angular/core';
import { HttpClient, HttpErrorResponse, HttpParams } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import type {
  AppDef, AppSchema, FieldAccess, FieldDef, FieldPatch, FieldSpec, Filter,
  FormulaCheck, ListResult, PlanView, RecordView, RoleDef, RolePermissions,
  Sort, TableDef, TablePermission, ApiError,
} from './models';

/** Carries the server's error envelope so forms can show per-field messages. */
export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly error: ApiError,
  ) {
    super(error.message);
    this.name = 'ApiFailure';
  }

  /** physicalName -> message, for painting a form. */
  get fieldErrors(): Map<string, string> {
    return new Map((this.error.fields ?? []).map((f) => [f.field, f.message]));
  }

  get needsConfirmation(): boolean {
    return this.error.code === 'confirmationRequired';
  }
}

export interface ListOptions {
  filters?: Filter[];
  sort?: Sort[];
  limit?: number;
  offset?: number;
  search?: string;
  includeDeleted?: boolean;
}

@Injectable({ providedIn: 'root' })
export class Api {
  private readonly http = inject(HttpClient);
  private readonly base = '/api';

  /**
   * The role the UI is impersonating, or null for administrator.
   *
   * It is a signal because switching it has to re-run whatever is on screen —
   * seeing the app as a role is the only way to check a permission setup
   * without logging out.
   */
  readonly actingRole = signal<RoleDef | null>(null);

  private headers(): Record<string, string> {
    const role = this.actingRole();
    return role === null ? {} : { 'x-lattice-role': role.id };
  }

  private async call<T>(
    method: 'get' | 'post' | 'patch' | 'put' | 'delete',
    path: string,
    body?: unknown,
    params?: HttpParams,
  ): Promise<T> {
    try {
      return await firstValueFrom(
        this.http.request<T>(method.toUpperCase(), `${this.base}${path}`, {
          body,
          headers: this.headers(),
          ...(params === undefined ? {} : { params }),
        }),
      );
    } catch (error) {
      if (error instanceof HttpErrorResponse) {
        const envelope = (error.error as { error?: ApiError } | null)?.error;
        throw new ApiFailure(
          error.status,
          envelope ?? {
            code: 'network',
            message: error.status === 0 ? 'Cannot reach the API. Is it running?' : error.message,
          },
        );
      }
      throw error;
    }
  }

  // -- Apps ---------------------------------------------------------------

  async listApps(): Promise<AppDef[]> {
    return (await this.call<{ apps: AppDef[] }>('get', '/apps')).apps;
  }

  createApp(label: string): Promise<AppDef> {
    return this.call<AppDef>('post', '/apps', { label });
  }

  schema(appId: string): Promise<AppSchema> {
    return this.call<AppSchema>('get', `/apps/${appId}/schema`);
  }

  deleteApp(appId: string): Promise<void> {
    return this.call<void>('delete', `/apps/${appId}`);
  }

  // -- Tables -------------------------------------------------------------

  createTable(appId: string, label: string, fields: FieldSpec[] = []): Promise<TableDef> {
    return this.call<TableDef>('post', `/apps/${appId}/tables`, { label, fields });
  }

  renameTable(appId: string, tableId: string, patch: { label?: string; physicalName?: string }): Promise<TableDef> {
    return this.call<TableDef>('patch', `/apps/${appId}/tables/${tableId}`, patch);
  }

  deleteTable(appId: string, tableId: string): Promise<void> {
    return this.call<void>('delete', `/apps/${appId}/tables/${tableId}`);
  }

  // -- Fields -------------------------------------------------------------

  addField(appId: string, tableId: string, spec: FieldSpec): Promise<FieldDef> {
    return this.call<FieldDef>('post', `/apps/${appId}/tables/${tableId}/fields`, spec);
  }

  /** The dry run: what would happen, and what it would cost. */
  previewField(appId: string, tableId: string, fieldId: string, patch: FieldPatch): Promise<PlanView> {
    return this.call<PlanView>('post', `/apps/${appId}/tables/${tableId}/fields/${fieldId}/preview`, patch);
  }

  updateField(
    appId: string, tableId: string, fieldId: string, patch: FieldPatch, confirm = false,
  ): Promise<{ field: FieldDef; plan: PlanView }> {
    const params = confirm ? new HttpParams().set('confirm', 'true') : undefined;
    return this.call('patch', `/apps/${appId}/tables/${tableId}/fields/${fieldId}`, patch, params);
  }

  deleteField(appId: string, tableId: string, fieldId: string): Promise<void> {
    return this.call<void>('delete', `/apps/${appId}/tables/${tableId}/fields/${fieldId}`);
  }

  checkFormula(appId: string, tableId: string, expression: string): Promise<FormulaCheck> {
    return this.call<FormulaCheck>('post', `/apps/${appId}/tables/${tableId}/formula/check`, { expression });
  }

  async formulaFunctions(): Promise<string[]> {
    return (await this.call<{ functions: string[] }>('get', '/formula/functions')).functions;
  }

  // -- Records ------------------------------------------------------------

  listRecords(appId: string, tableId: string, options: ListOptions = {}): Promise<ListResult> {
    let params = new HttpParams();
    if (options.filters?.length) params = params.set('filter', JSON.stringify(options.filters));
    if (options.sort?.length) {
      params = params.set('sort', options.sort.map((s) => `${s.field}:${s.direction}`).join(','));
    }
    if (options.limit !== undefined) params = params.set('limit', String(options.limit));
    if (options.offset) params = params.set('offset', String(options.offset));
    if (options.search) params = params.set('search', options.search);
    if (options.includeDeleted) params = params.set('includeDeleted', 'true');

    return this.call<ListResult>('get', `/apps/${appId}/tables/${tableId}/records`, undefined, params);
  }

  getRecord(appId: string, tableId: string, id: string): Promise<RecordView> {
    return this.call<RecordView>('get', `/apps/${appId}/tables/${tableId}/records/${id}`);
  }

  createRecord(appId: string, tableId: string, values: Record<string, unknown>): Promise<RecordView> {
    return this.call<RecordView>('post', `/apps/${appId}/tables/${tableId}/records`, values);
  }

  updateRecord(appId: string, tableId: string, id: string, values: Record<string, unknown>): Promise<RecordView> {
    return this.call<RecordView>('patch', `/apps/${appId}/tables/${tableId}/records/${id}`, values);
  }

  deleteRecord(appId: string, tableId: string, id: string): Promise<void> {
    return this.call<void>('delete', `/apps/${appId}/tables/${tableId}/records/${id}`);
  }

  restoreRecord(appId: string, tableId: string, id: string): Promise<RecordView> {
    return this.call<RecordView>('post', `/apps/${appId}/tables/${tableId}/records/${id}/restore`);
  }

  // -- Roles --------------------------------------------------------------

  async listRoles(appId: string): Promise<RoleDef[]> {
    return (await this.call<{ roles: RoleDef[] }>('get', `/apps/${appId}/roles`)).roles;
  }

  createRole(appId: string, name: string): Promise<RoleDef> {
    return this.call<RoleDef>('post', `/apps/${appId}/roles`, { name });
  }

  deleteRole(appId: string, roleId: string): Promise<void> {
    return this.call<void>('delete', `/apps/${appId}/roles/${roleId}`);
  }

  rolePermissions(appId: string, roleId: string): Promise<RolePermissions> {
    return this.call<RolePermissions>('get', `/apps/${appId}/roles/${roleId}/permissions`);
  }

  setTablePermission(
    appId: string, roleId: string, tableId: string, permission: Omit<TablePermission, 'tableId'>,
  ): Promise<TablePermission> {
    return this.call<TablePermission>('put', `/apps/${appId}/roles/${roleId}/tables/${tableId}`, permission);
  }

  setFieldAccess(appId: string, roleId: string, fieldId: string, access: FieldAccess): Promise<unknown> {
    return this.call('put', `/apps/${appId}/roles/${roleId}/fields/${fieldId}`, { access });
  }
}
