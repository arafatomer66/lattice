import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { Api } from '../core/api';
import { Toasts } from '../core/toast';
import type { AppDef } from '../core/models';

@Component({
  selector: 'app-apps',
  imports: [FormsModule, RouterLink],
  styles: `
    .page { max-width: 720px; margin: 0 auto; padding: 48px 20px; }
    .brand { display: flex; align-items: baseline; gap: 10px; margin-bottom: 6px; }
    .brand h1 { font-size: 26px; letter-spacing: -0.02em; }
    .lede { color: var(--text-muted); margin: 0 0 28px; }
    .app-row {
      display: flex; align-items: center; gap: 12px;
      padding: 12px 14px; border: 1px solid var(--border); border-radius: var(--radius-lg);
      background: var(--surface); margin-bottom: 8px;
    }
    .app-row:hover { border-color: var(--border-strong); }
    .app-name { font-weight: 600; }
  `,
  template: `
    <div class="page">
      <div class="brand">
        <h1>Lattice</h1>
        <span class="tag accent">schema-driven CRUD</span>
      </div>
      <p class="lede">
        Define tables and fields; Lattice generates real Postgres tables and everything over them.
      </p>

      @if (loading()) {
        <div class="row"><span class="spinner"></span><span class="muted">Loading…</span></div>
      } @else {
        @for (app of apps(); track app.id) {
          <div class="app-row">
            <div class="grow">
              <div class="app-name">{{ app.label }}</div>
              <div class="mono faint">{{ app.schemaName }}</div>
            </div>
            <a class="tag accent" [routerLink]="['/apps', app.id, 'design']">Design</a>
            <button class="small danger" (click)="remove(app)">Delete</button>
          </div>
        } @empty {
          <div class="empty">No apps yet. Create one to get started.</div>
        }

        <form class="row" style="margin-top: 20px" (ngSubmit)="create()">
          <input
            class="grow"
            [(ngModel)]="newLabel"
            name="label"
            placeholder="New app name, e.g. Sales CRM"
            [disabled]="creating()" />
          <button class="primary" type="submit" [disabled]="creating() || newLabel().trim() === ''">
            Create app
          </button>
        </form>
      }
    </div>
  `,
})
export class AppsPage {
  private readonly api = inject(Api);
  private readonly toasts = inject(Toasts);
  private readonly router = inject(Router);

  readonly apps = signal<AppDef[]>([]);
  readonly loading = signal(true);
  readonly creating = signal(false);
  readonly newLabel = signal('');

  constructor() {
    // The role only means anything inside an app, so it is cleared on the way out.
    this.api.actingRole.set(null);
    void this.load();
  }

  private async load(): Promise<void> {
    this.loading.set(true);
    try {
      this.apps.set(await this.api.listApps());
    } catch (error) {
      this.toasts.error(error);
    } finally {
      this.loading.set(false);
    }
  }

  async create(): Promise<void> {
    const label = this.newLabel().trim();
    if (label === '') return;

    this.creating.set(true);
    try {
      const app = await this.api.createApp(label);
      this.newLabel.set('');
      await this.router.navigate(['/apps', app.id, 'design']);
    } catch (error) {
      this.toasts.error(error);
    } finally {
      this.creating.set(false);
    }
  }

  async remove(app: AppDef): Promise<void> {
    const confirmed = confirm(
      `Delete "${app.label}"?\n\nThis drops the Postgres schema ${app.schemaName} and every row in it. It cannot be undone.`,
    );
    if (!confirmed) return;

    try {
      await this.api.deleteApp(app.id);
      this.toasts.success(`Deleted ${app.label}`);
      await this.load();
    } catch (error) {
      this.toasts.error(error);
    }
  }
}
