import '../../src/ui/styles.css';
import { mountMerchCollectorApp } from '../../src/ui/app';

const root = document.getElementById('app');
if (root) {
  mountMerchCollectorApp(root, { mode: 'sidepanel' });
}
