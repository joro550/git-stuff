import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { angularRoutes } from '../src/angular-routes.js';

test('maps Angular routes, nested and lazy routes, guards and components at a revision', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-angular-routes-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    const app = `import { Routes } from '@angular/router';
import { HomeComponent } from './home';
import { authGuard as requireAuth } from './guard';
export const routes: Routes = [
  { path: '', component: HomeComponent, canActivate: [requireAuth], children: [{path: 'child', redirectTo: '/'}] },
  { path: 'admin', loadChildren: () => import('./admin.routes').then(m => m.ADMIN_ROUTES) },
  { path: 'lazy', loadComponent: () => import('./lazy').then(m => m.LazyComponent) }
];\n`;
    await fs.writeFile(path.join(dir, 'app.routes.ts'), app);
    await fs.writeFile(path.join(dir, 'home.ts'), 'export class HomeComponent {}\n');
    await fs.writeFile(path.join(dir, 'guard.ts'), 'export function authGuard() { return true; }\n');
    await fs.writeFile(path.join(dir, 'lazy.ts'), 'export class LazyComponent {}\n');
    await fs.writeFile(path.join(dir, 'admin.routes.ts'), "import { Routes } from '@angular/router';\nexport const ADMIN_ROUTES: Routes = [{ path: 'reports' }];\n");
    await fs.writeFile(path.join(dir, 'app.config.ts'), "import { provideRouter } from '@angular/router';\nimport { routes } from './app.routes';\nprovideRouter(routes);\n");
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-qm', 'routes']);
    const head = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    await fs.writeFile(path.join(dir, 'admin.routes.ts'), "import { Routes } from '@angular/router';\nexport const ADMIN_ROUTES: Routes = [{ path: 'new' }];\n");
    const result = await angularRoutes(dir, { rev: head, path: 'app.routes.ts', content: app });
    const group = result.groups.find((item) => item.path === 'app.routes.ts');
    assert.ok(group);
    assert.equal(result.groups.filter((item) => item.path === 'app.routes.ts').length, 1);
    assert.equal(group.routes[0].component.path, 'home.ts');
    assert.equal(group.routes[0].guards[0].path, 'guard.ts');
    assert.equal(group.routes[0].children[0].routePath, 'child');
    assert.equal(group.routes[1].children[0].routePath, 'reports');
    assert.equal(group.routes[2].component.path, 'lazy.ts');
    await assert.rejects(angularRoutes(dir, { rev: head, path: 'app.routes.ts', content: 'stale' }), /changed/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
