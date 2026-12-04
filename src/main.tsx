import { render } from '@solidjs/web';
import './index.css';
import { App } from './ui/App';

const rootEl = document.getElementById('root');
if (rootEl) {
  render(() => <App />, rootEl);
}
