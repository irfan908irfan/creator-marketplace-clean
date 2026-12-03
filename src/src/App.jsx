import React, { useState } from 'react';
import AdminPortalApp from './pages/AdminPortalApp';
import OrderManagementDashboard from './pages/OrderManagementDashboard';
import ProductCatalogManager from './pages/ProductCatalogManager';
import AccountProfileManager from './pages/AccountProfileManager';
import AuditLogExplorer from './pages/AuditLogExplorer';

const TABS = [
  { id: 'orders', label: 'Orders & Coupons', Component: OrderManagementDashboard },
  { id: 'products', label: 'Products', Component: ProductCatalogManager },
  { id: 'account', label: 'Account & Payouts', Component: AccountProfileManager },
  { id: 'audit', label: 'Audit Logs', Component: AuditLogExplorer },
  { id: 'admin', label: 'Admin Portal', Component: AdminPortalApp },
];

function getTabFromUrl() {
  const path = window.location.pathname.replace('/', '');
  const found = TABS.find((tab) => tab.id === path);
  return found ? found.id : 'orders';
}

export default function App() {
  const [activeTab, setActiveTab] = useState(getTabFromUrl);

  const handleTabChange = (tabId) => {
    setActiveTab(tabId);
    window.history.pushState(null, '', '/' + tabId);
  };

  const currentTab = TABS.find((tab) => tab.id === activeTab) || TABS[0];
  const ActiveComponent = currentTab.Component;

  return (
    <div className="app-shell" style={{ minHeight: '100vh', padding: '16px' }}>
      <header style={{ marginBottom: '20px' }}>
        <h1 style={{ margin: '0 0 12px 0', fontSize: '1.4rem' }}>
          Creator Marketplace Workspace
        </h1>
        <nav
          aria-label="Main sections"
          style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}
        >
          {TABS.map((tab) => {
            const isActive = tab.id === activeTab;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => handleTabChange(tab.id)}
                style={{
                  padding: '8px 14px',
                  borderRadius: '8px',
                  border: '1px solid #d0d7de',
                  cursor: 'pointer',
                  fontWeight: isActive ? '600' : '400',
                  backgroundColor: isActive ? '#111827' : '#ffffff',
                  color: isActive ? '#ffffff' : '#111827',
                }}
              >
                {tab.label}
              </button>
            );
          })}
        </nav>
      </header>

      <main className="main-content">
        <ActiveComponent />
      </main>
    </div>
  );
   }
