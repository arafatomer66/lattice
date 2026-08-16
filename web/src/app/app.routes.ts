import type { Routes } from '@angular/router';

export const routes: Routes = [
  {
    path: '',
    loadComponent: () => import('./pages/apps.page').then((m) => m.AppsPage),
  },
  {
    path: 'apps/:appId',
    loadComponent: () => import('./pages/app-shell.page').then((m) => m.AppShellPage),
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'design' },
      { path: 'design', loadComponent: () => import('./pages/designer.page').then((m) => m.DesignerPage) },
      { path: 'design/:tableId', loadComponent: () => import('./pages/designer.page').then((m) => m.DesignerPage) },
      { path: 'data/:tableId', loadComponent: () => import('./pages/records.page').then((m) => m.RecordsPage) },
      { path: 'roles', loadComponent: () => import('./pages/roles.page').then((m) => m.RolesPage) },
    ],
  },
  { path: '**', redirectTo: '' },
];
