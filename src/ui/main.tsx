import React from 'react';
import { createRoot } from 'react-dom/client';
import { bridge } from './bridge';
import { App } from './App';
import './styles.css';
import './styles/genui-openui.css';
import './styles/avatar.css';
import './styles/sidebar-views.css';
import './styles/ux-polish.css';

if (typeof document !== 'undefined') {
  const syncAppHidden = () => {
    document.documentElement.dataset.appHidden = document.hidden ? 'true' : '';
  };
  syncAppHidden();
  document.addEventListener('visibilitychange', syncAppHidden);
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || String(error) || '未知渲染错误',
    };
  }

  override render() {
    if (this.state.hasError) {
      return (
        <div
          style={{
            height: '100vh',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 24,
            background: 'var(--bg-primary, #fff)',
            color: 'var(--fg-primary, #1f1f1f)',
          }}
        >
          <div className="error-card" style={{ maxWidth: 460, width: '100%' }}>
            <div className="error-card-top">
              <div className="error-card-head">
                <span>Captain 界面渲染遇到异常</span>
              </div>
              <div className="error-card-actions">
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={() => this.setState({ hasError: false, message: '' })}
                >
                  尝试恢复
                </button>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => window.location.reload()}
                >
                  刷新页面
                </button>
              </div>
            </div>
            <div className="error-card-msg">{this.state.message}</div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

void bridge.init();

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <AppErrorBoundary>
        <App />
      </AppErrorBoundary>
    </React.StrictMode>,
  );
}
