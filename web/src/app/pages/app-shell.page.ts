import { Component, effect, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { Api } from '../core/api';
import { SchemaStore } from '../core/schema-store';
import { Toasts } from '../core/toast';

@Component({
  selector: 'app-shell',
  imports: [RouterOutlet, RouterLink, RouterLinkActive, FormsModule],
  providers: [SchemaStore],
  styles: `
    :host { display: block; height: 100vh; }
    .shell { display: grid; grid-template-columns: 232px 1fr; height: 100%; }

    aside {
      background: var(--surface);
      border-right: 1px solid var(--border);
      display: flex; flex-direction: column;
      overflow-y: auto;
    }
    .aside-head { padding: 14px 14px 10px; border-bottom: 1px solid var(--border); }
    .aside-head .name { font-weight: 600; }
    .back { font-size: 12px; color: var(--text-muted); }
    .back:hover { color: var(--accent); }

    nav { padding: 10px 8px; }
    .nav-label {
      font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em;
      color: var(--text-faint); padding: 10px 6px 5px;
    }
    .nav-link {
      display: flex; align-items: center; gap: 8px;
      padding: 6px 8px; border-radius: var(--radius);
      color: var(--text); font-size: 13px; text-decoration: none;
    }
    .nav-link:hover { background: var(--surface-2); text-decoration: none; }
    .nav-link.active { background: var(--accent-soft); color: var(--accent); font-weight: 500; }

    .role-bar { margin-top: auto; padding: 10px; border-top: 1px solid var(--border); }
    .role-bar select { font-size: 12px; padding: 4px 6px; }

    main { overflow-y: auto; }
    .impersonating {
      background: var(--warn-soft); color: var(--warn);
      padding: 6px 16px; font-size: 12px;
      border-bottom: 1px solid color-mix(in srgb, var(--warn) 30%, transparent);
      display: flex; align-items: center; gap: 10px;
    }
  `,
  template: `
    <div class="shell">
      <aside>
        <div class="aside-head">
          <a class="back" routerLink="/">← All apps</a>
          <div class="name">{{ store.app()?.label ?? '…' }}</div>
          <div class="mono faint">{{ store.app()?.schemaName }}</div>
        </div>

        <nav>
          <div class="nav-label">Data</div>
          @for (table of store.tables(); track table.id) {
            <a class="nav-link" [routerLink]="['data', table.id]" routerLinkActive="active">
              <span class="grow truncate">{{ table.label }}</span>
            </a>
          } @empty {
            <div class="faint small-text" style="padding: 4px 8px">No tables yet</div>
          }

          <div class="nav-label">Configure</div>
          <a class="nav-link" routerLink="design" routerLinkActive="active">Schema designer</a>
          <a class="nav-link" routerLink="roles" routerLinkActive="active">Roles &amp; permissions</a>
        </nav>

        <div class="role-bar">
          <label for="role">Viewing as</label>
          <select id="role" [ngModel]="roleId()" (ngModelChange)="switchRole($event)">
            <option value="">Administrator</option>
            @for (role of roles(); track role.id) {
              <option [value]="role.id">{{ role.name }}</option>
            }
          </select>
        </div>
      </aside>

      <main>
        @if (api.actingRole(); as role) {
          <div class="impersonating">
            <span>Viewing as <strong>{{ role.name }}</strong> — permissions are enforced.</span>
            <button class="small ghost" (click)="switchRole('')">Back to administrator</button>
          </div>
        }

        @if (store.error(); as message) {
          <div style="padding: 20px">
            <div class="callout danger">{{ message }}</div>
          </div>
        } @else if (store.loading()) {
          <div style="padding: 20px" class="row">
            <span class="spinner"></span><span class="muted">Loading schema…</span>
          </div>
        } @else {
          <router-outlet />
        }
      </main>
    </div>
  `,
})
export class AppShellPage {
  readonly appId = input.required<string>();

  readonly store = inject(SchemaStore);
  readonly api = inject(Api);
  private readonly toasts = inject(Toasts);

  readonly roles = this.store.roles;
  readonly roleId = signal('');

  constructor() {
    effect(() => {
      void this.store.load(this.appId());
    });
  }

  switchRole(roleId: string): void {
    this.roleId.set(roleId);
    const role = this.roles().find((r) => r.id === roleId) ?? null;
    this.api.actingRole.set(role);
    this.toasts.info(role === null ? 'Viewing as administrator' : `Viewing as ${role.name}`);
    void this.store.refresh();
  }
}
