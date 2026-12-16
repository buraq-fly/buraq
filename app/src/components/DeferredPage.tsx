// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { Component, Suspense, type ReactNode } from 'react';
import { ViewLoading } from './ViewLoading';

export class DeferredPage extends Component<{ label: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) {
      return (
        <div className="view-loading" role="alert">
          <p>Couldn’t open this screen. Reload to try again.</p>
          <button type="button" className="plain" onClick={() => location.reload()}>Reload</button>
        </div>
      );
    }
    return <Suspense fallback={<ViewLoading label={this.props.label} />}>{this.props.children}</Suspense>;
  }
}
