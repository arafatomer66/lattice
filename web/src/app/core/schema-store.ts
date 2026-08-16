import { Injectable, computed, inject, signal } from '@angular/core';
import { Api } from './api';
import type { AppDef, RoleDef, TableDef } from './models';

/**
 * The app's schema, loaded once at the shell and shared by every page under it.
 *
 * Provided by the shell component rather than at the root, so navigating to a
 * different app gets a fresh instance and there is no stale-app state to clear.
 */
@Injectable()
export class SchemaStore {
  private readonly api = inject(Api);

  readonly appId = signal('');
  readonly app = signal<AppDef | null>(null);
  readonly tables = signal<TableDef[]>([]);
  readonly loading = signal(true);
  readonly error = signal<string | null>(null);

  /**
   * Roles live here rather than in the roles page, because the shell's
   * "viewing as" picker has to see one the moment it is created.
   */
  readonly roles = signal<RoleDef[]>([]);

  readonly isEmpty = computed(() => !this.loading() && this.tables().length === 0);

  async load(appId: string): Promise<void> {
    this.appId.set(appId);
    this.loading.set(true);
    this.error.set(null);
    try {
      const schema = await this.api.schema(appId);
      this.app.set(schema.app);
      this.tables.set(schema.tables);
      await this.loadRoles();
    } catch (error) {
      this.error.set(error instanceof Error ? error.message : String(error));
    } finally {
      this.loading.set(false);
    }
  }

  /** Roles are optional; failing to list them should not blank the app. */
  async loadRoles(): Promise<void> {
    try {
      this.roles.set(await this.api.listRoles(this.appId()));
    } catch {
      this.roles.set([]);
    }
  }

  /** Reload after any schema change, so every page sees the same shape. */
  refresh(): Promise<void> {
    return this.load(this.appId());
  }

  table(tableId: string | null | undefined): TableDef | undefined {
    return tableId == null ? undefined : this.tables().find((t) => t.id === tableId);
  }

  labelFor(tableId: string | undefined): string {
    return this.table(tableId)?.label ?? 'Unknown table';
  }
}
