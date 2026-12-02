import './styles.css';
import { App } from './app';

const root = document.querySelector<HTMLElement>('#app');
if (!root) throw new Error('页面缺少 #app 容器。');

const app = new App(root);
(window as unknown as { __oralHistoryApp: App }).__oralHistoryApp = app;

