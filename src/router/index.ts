import { createRouter, createWebHashHistory } from "vue-router";
const DashboardView = () => import("../views/DashboardView.vue");
const SettingsLayout = () => import("../layouts/SettingsLayout.vue");
const SessionsView = () => import("../views/SessionsView.vue");
const KeysView = () => import("../views/KeysView.vue");
const ScriptsView = () => import("../views/ScriptsView.vue");

const routes = [
  {
    path: "/",
    redirect: "/sessions",
  },
  {
    path: "/sessions",
    name: "sessions",
    component: SessionsView,
  },
  {
    path: "/workspace",
    name: "workspace",
    component: DashboardView,
  },
  {
    path: "/settings",
    name: "settings",
    component: SettingsLayout,
  },
  {
    path: "/keys",
    name: "keys",
    component: KeysView,
  },
  {
    path: "/scripts",
    name: "scripts",
    component: ScriptsView,
  },
  {
    path: "/credential-graph",
    redirect: "/keys",
  },
];

export const router = createRouter({
  history: createWebHashHistory(),
  routes,
});
