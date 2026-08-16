import { Component, Injectable, signal } from '@angular/core';
import { ApiFailure } from './api';

interface Toast {
  id: number;
  message: string;
  kind: 'info' | 'error' | 'success';
}

@Injectable({ providedIn: 'root' })
export class Toasts {
  private nextId = 0;
  readonly items = signal<Toast[]>([]);

  private push(message: string, kind: Toast['kind'], ms: number): void {
    const id = this.nextId++;
    this.items.update((list) => [...list, { id, message, kind }]);
    setTimeout(() => this.items.update((list) => list.filter((t) => t.id !== id)), ms);
  }

  info(message: string): void { this.push(message, 'info', 4000); }
  success(message: string): void { this.push(message, 'success', 3500); }

  /**
   * Errors linger, because they usually need reading twice — a failed migration
   * message carries the SQL that failed.
   */
  error(error: unknown): void {
    const message =
      error instanceof ApiFailure ? error.message
      : error instanceof Error ? error.message
      : String(error);
    this.push(message, 'error', 9000);
  }
}

@Component({
  selector: 'app-toasts',
  template: `
    <div class="toasts">
      @for (toast of toasts.items(); track toast.id) {
        <div class="toast" [class.error]="toast.kind === 'error'" [class.success]="toast.kind === 'success'">
          {{ toast.message }}
        </div>
      }
    </div>
  `,
})
export class ToastHost {
  constructor(readonly toasts: Toasts) {}
}
