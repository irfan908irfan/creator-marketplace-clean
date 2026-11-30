import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  AdminApi,
  AdminCapability,
  AdminRoleGuard,
  OrderWorkflowRules,
  OrderCancellationRules,
  normalizeTenantId,
  normalizeAdminRole,
  formatPaisaAsPkr,
  priceRupeesToPaisa,
  formatBpsAsPercent,
  formatDateTime
} from '../services/adminApiClient';

const SESSION_STORAGE_KEY = 'saas_admin_session_v1';

const STAT_CARDS = [
  { key: 'totalCreators', label: 'Total Creators', currency: false },
  { key: 'activeCreators', label: 'Active Creators', currency: false },
  { key: 'inactiveCreators', label: 'Inactive Creators', currency: false },
  { key: 'totalCustomers', label: 'Total Customers', currency: false },
  { key: 'totalProducts', label: 'Total Products', currency: false },
  { key: 'lowStockProducts', label: 'Low Stock', currency: false },
  { key: 'totalOrders', label: 'Total Orders', currency: false },
  { key: 'pendingOrders', label: 'Pending Orders', currency: false },
  { key: 'cancelledOrders', label: 'Cancelled Orders', currency: false },
  { key: 'deliveredOrders', label: 'Delivered Orders', currency: false },
  { key: 'grossRevenue', label: 'Gross Revenue', currency: true },
  { key: 'platformProfit', label: 'Platform Commission', currency: true },
  { key: 'totalCreatorEarnings', label: 'Creator Earnings', currency: true },
  { key: 'totalDelivery', label: 'Delivery Charges', currency: true }
];

export default function AdminPortalApp() {
  const [session, setSession] = useState(() => {
    try {
      const raw = localStorage.getItem(SESSION_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const role = normalizeAdminRole(parsed.role);
      if (!parsed.token || !role) return null;
      return {
        token: parsed.token,
        refreshToken: parsed.refreshToken || '',
        role,
        tenantId: normalizeTenantId(parsed.tenantId)
      };
    } catch {
      return null;
    }
  });

  const [loginForm, setLoginForm] = useState({
    email: '',
    password: '',
    tenantId: 'default-tenant'
  });
  const [loginError, setLoginError] = useState('');
  const [loginLoading, setLoginLoading] = useState(false);

  const [activeTab, setActiveTab] = useState('dashboard');
  const [toast, setToast] = useState(null);
  const toastTimerRef = useRef(null);

  const [stats, setStats] = useState({});
  const [lastUpdated, setLastUpdated] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [statsLoading, setStatsLoading] = useState(false);

  const [products, setProducts] = useState([]);
  const [productSearch, setProductSearch] = useState('');
  const [productCategory, setProductCategory] = useState('');
  const [newProduct, setNewProduct] = useState({
    creatorId: '',
    name: '',
    sku: '',
    category: '',
    priceRupees: '',
    stock: '10',
    imageUrl: ''
  });

  const [orders, setOrders] = useState([]);
  const [orderStatusFilter, setOrderStatusFilter] = useState('All');
  const [trackingByOrder, setTrackingByOrder] = useState({});
  const [codCollectedByOrder, setCodCollectedByOrder] = useState({});
  const [cancelReasonByOrder, setCancelReasonByOrder] = useState({});

  const [creators, setCreators] = useState([]);
  const [creatorAction, setCreatorAction] = useState({
    creatorId: '',
    isActive: false,
    note: ''
  });

  const [customers, setCustomers] = useState([]);

  const [auditLogs, setAuditLogs] = useState([]);
  const [auditActionFilter, setAuditActionFilter] = useState('');

  const [settings, setSettings] = useState({
    commissionBps: 1000,
    defaultDeliveryPaisa: 25000
  });

  const notify = useCallback((type, text) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ type, text });
    toastTimerRef.current = setTimeout(() => setToast(null), 4000);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const persistSession = useCallback((next) => {
    setSession(next);
    if (next) {
      localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(next));
    } else {
      localStorage.removeItem(SESSION_STORAGE_KEY);
    }
  }, []);

  const handleRefreshSession = useCallback(async () => {
    if (!session?.refreshToken) return null;
    const data = await AdminApi.post('/api/auth/refresh', {
      token: session.token,
      tenantId: session.tenantId,
      allowRefresh: false,
      body: {
        refreshToken: session.refreshToken,
        tenantId: session.tenantId
      }
    });
    const nextToken = (data.token || data.accessToken || '').toString().trim();
    if (!nextToken) return null;
    const updated = {
      ...session,
      token: nextToken,
      refreshToken: (data.refreshToken || session.refreshToken).toString().trim(),
      role: normalizeAdminRole(data.role) || session.role,
      tenantId: normalizeTenantId(data.tenantId || session.tenantId)
    };
    persistSession(updated);
    return updated;
  }, [session, persistSession]);

  const handleLogout = async () => {
    if (session?.token) {
      try {
        await AdminApi.post('/api/auth/logout', {
          token: session.token,
          tenantId: session.tenantId,
          allowRefresh: false
        });
      } catch {
        // Ignore network errors on logout
      }
    }
    persistSession(null);
    setActiveTab('dashboard');
  };

  const handleLoginSubmit = async (e) => {
    e.preventDefault();
    setLoginError('');
    setLoginLoading(true);
    const cleanTenant = normalizeTenantId(loginForm.tenantId);

    try {
      const data = await AdminApi.post('/api/admin/login', {
        tenantId: cleanTenant,
        allowRefresh: false,
        body: {
          email: loginForm.email.trim().toLowerCase(),
          password: loginForm.password,
          tenantId: cleanTenant
        }
      });

      const token = (data.token || '').toString().trim();
      const rawRole = data.role || data.user?.role;
      const normalizedRole = normalizeAdminRole(rawRole);

      if (!token) throw new Error('Server returned an empty token.');
      if (!normalizedRole)
        throw new Error('This account does not have admin access.');

      persistSession({
        token,
        refreshToken: (data.refreshToken || '').toString().trim(),
        role: normalizedRole,
        tenantId: normalizeTenantId(data.tenantId || data.tenant || cleanTenant)
      });
    } catch (err) {
      setLoginError(err.message || 'Login failed.');
    } finally {
      setLoginLoading(false);
    }
  };

  const fetchDashboardStats = useCallback(async () => {
    if (!session) return;
    setStatsLoading(true);
    try {
      const query = {};
      if (startDate) query.startDate = `${startDate}T00:00:00.000Z`;
      if (endDate) query.endDate = `${endDate}T23:59:59.999Z`;

      const data = await AdminApi.get('/api/admin/dashboard-stats', {
        token: session.token,
        tenantId: session.tenantId,
        queryParameters: Object.keys(query).length ? query : null,
        onRefreshSession: handleRefreshSession
      });
      setStats(data.stats && typeof data.stats === 'object' ? data.stats : {});
      setLastUpdated(
        formatDateTime(data.serverTime || new Date().toISOString())
      );
    } catch (err) {
      if (err.isUnauthorized) {
        persistSession(null);
      } else {
        notify('error', err.message);
      }
    } finally {
      setStatsLoading(false);
    }
  }, [session, startDate, endDate, handleRefreshSession, persistSession, notify]);

  const fetchProducts = useCallback(async () => {
    if (!session) return;
    try {
      const query = {};
      if (productSearch.trim()) query.search = productSearch.trim();
      if (productCategory.trim()) query.category = productCategory.trim();
      const data = await AdminApi.get('/api/products', {
        token: session.token,
        tenantId: session.tenantId,
        queryParameters: Object.keys(query).length ? query : null,
        onRefreshSession: handleRefreshSession
      });
      setProducts(Array.isArray(data.products) ? data.products : []);
    } catch (err) {
      notify('error', err.message);
    }
  }, [session, productSearch, productCategory, handleRefreshSession, notify]);

  const fetchOrders = useCallback(async () => {
    if (!session) return;
    try {
      const query =
        orderStatusFilter !== 'All' ? { status: orderStatusFilter } : null;
      const data = await AdminApi.get('/api/admin/orders', {
        token: session.token,
        tenantId: session.tenantId,
        queryParameters: query,
        onRefreshSession: handleRefreshSession
      });
      setOrders(Array.isArray(data.orders) ? data.orders : []);
    } catch (err) {
      notify('error', err.message);
    }
  }, [session, orderStatusFilter, handleRefreshSession, notify]);

  const fetchCreators = useCallback(async () => {
    if (!session) return;
    if (!AdminRoleGuard.can(session.role, AdminCapability.VIEW_CREATORS)) return;
    try {
      const data = await AdminApi.get('/api/admin/creators', {
        token: session.token,
        tenantId: session.tenantId,
        onRefreshSession: handleRefreshSession
      });
      const list = Array.isArray(data.creators)
        ? data.creators
        : Array.isArray(data.users)
          ? data.users
          : [];
      setCreators(list);
    } catch (err) {
      notify('error', err.message);
    }
  }, [session, handleRefreshSession, notify]);

  const fetchCustomers = useCallback(async () => {
    if (!session) return;
    try {
      const data = await AdminApi.get('/api/admin/customers', {
        token: session.token,
        tenantId: session.tenantId,
        onRefreshSession: handleRefreshSession
      });
      setCustomers(Array.isArray(data.customers) ? data.customers : []);
    } catch (err) {
      notify('error', err.message);
    }
  }, [session, handleRefreshSession, notify]);

  const fetchAuditLogs = useCallback(async () => {
    if (!session) return;
    try {
      const query = auditActionFilter.trim()
        ? { action: auditActionFilter.trim() }
        : null;
      const data = await AdminApi.get('/api/admin/audit-logs', {
        token: session.token,
        tenantId: session.tenantId,
        queryParameters: query,
        onRefreshSession: handleRefreshSession
      });
      setAuditLogs(Array.isArray(data.logs) ? data.logs : []);
    } catch (err) {
      notify('error', err.message);
    }
  }, [session, auditActionFilter, handleRefreshSession, notify]);

  const fetchSettings = useCallback(async () => {
    if (!session) return;
    try {
      const data = await AdminApi.get('/api/admin/settings', {
        token: session.token,
        tenantId: session.tenantId,
        onRefreshSession: handleRefreshSession
      });
      const s = data.settings || data;
      setSettings({
        commissionBps: Number(s.commissionBps ?? 1000),
        defaultDeliveryPaisa: Number(s.defaultDeliveryPaisa ?? 25000)
      });
    } catch (err) {
      notify('error', err.message);
    }
  }, [session, handleRefreshSession, notify]);

  useEffect(() => {
    if (!session) return;
    if (activeTab === 'dashboard') fetchDashboardStats();
    if (activeTab === 'catalog') fetchProducts();
    if (activeTab === 'orders') fetchOrders();
    if (activeTab === 'creators') fetchCreators();
    if (activeTab === 'customers') fetchCustomers();
    if (activeTab === 'audit') fetchAuditLogs();
    if (activeTab === 'settings') fetchSettings();
  }, [
    session,
    activeTab,
    fetchDashboardStats,
    fetchProducts,
    fetchOrders,
    fetchCreators,
    fetchCustomers,
    fetchAuditLogs,
    fetchSettings
  ]);

  const canDo = (cap) => {
    if (!session) return false;
    if (AdminRoleGuard.can(session.role, cap)) return true;
    notify('error', AdminRoleGuard.denialMessage(cap));
    return false;
  };

  const handleCreateProduct = async (e) => {
    e.preventDefault();
    if (!canDo(AdminCapability.MANAGE_PRODUCTS)) return;
    const priceMinor = priceRupeesToPaisa(newProduct.priceRupees);
    const stockNum = parseInt(newProduct.stock, 10);

    if (!priceMinor || Number.isNaN(stockNum) || stockNum < 0) {
      notify('error', 'Enter valid price (PKR) and non-negative stock.');
      return;
    }

    try {
      await AdminApi.post('/api/products', {
        token: session.token,
        tenantId: session.tenantId,
        onRefreshSession: handleRefreshSession,
        body: {
          creatorId: newProduct.creatorId.trim(),
          name: newProduct.name.trim(),
          sku: newProduct.sku.trim().toUpperCase(),
          category: newProduct.category.trim(),
          price: priceMinor,
          stock: stockNum,
          ...(newProduct.imageUrl.trim()
            ? { imageUrl: newProduct.imageUrl.trim() }
            : {})
        }
      });
      notify('success', 'Product created.');
      setNewProduct({
        creatorId: '',
        name: '',
        sku: '',
        category: '',
        priceRupees: '',
        stock: '10',
        imageUrl: ''
      });
      await fetchProducts();
    } catch (err) {
      notify('error', err.message);
    }
  };

  const handleArchiveProduct = async (productId) => {
    if (!canDo(AdminCapability.DELETE_PRODUCTS)) return;
    try {
      await AdminApi.delete(`/api/products/${productId}`, {
        token: session.token,
        tenantId: session.tenantId,
        onRefreshSession: handleRefreshSession,
        body: { archive: true }
      });
      notify('success', 'Product archived.');
      await fetchProducts();
    } catch (err) {
      notify('error', err.message);
    }
  };

  const handleAdvanceOrder = async (order) => {
    if (!canDo(AdminCapability.UPDATE_ORDERS)) return;
    const currentStage = order.orderStatus || order.status || 'Pending';
    const nextStatus = OrderWorkflowRules.nextStatusFor(currentStage);
    const needsCod = OrderWorkflowRules.requiresCodCollection(nextStatus);
    const codCollected = Boolean(codCollectedByOrder[order._id]);

    if (needsCod && !codCollected) {
      notify(
        'error',
        'Confirm COD Cash Collected before marking order Delivered.'
      );
      return;
    }

    const trackingNumber = (trackingByOrder[order._id] || '').trim();

    try {
      await AdminApi.patch(`/api/admin/orders/${order._id}/status`, {
        token: session.token,
        tenantId: session.tenantId,
        onRefreshSession: handleRefreshSession,
        body: {
          orderStatus: nextStatus,
          ...(needsCod ? { codCollected } : {}),
          ...(trackingNumber ? { trackingNumber } : {})
        }
      });
      notify('success', `Order updated to ${nextStatus}.`);
      await fetchOrders();
    } catch (err) {
      notify('error', err.message);
    }
  };

  const handleCancelOrder = async (order) => {
    if (!canDo(AdminCapability.CANCEL_ORDERS)) return;
    const stage = order.orderStatus || order.status || 'Pending';
    if (!OrderCancellationRules.canCancelStage(stage)) {
      notify('error', `Orders in ${stage} stage cannot be cancelled.`);
      return;
    }

    try {
      await AdminApi.patch(`/api/orders/${order._id}/cancel`, {
        token: session.token,
        tenantId: session.tenantId,
        onRefreshSession: handleRefreshSession,
        body: {
          orderStatus: 'Cancelled',
          restoreInventoryAndBalance: true,
          ...(cancelReasonByOrder[order._id]?.trim()
            ? { reason: cancelReasonByOrder[order._id].trim() }
            : {})
        }
      });
      notify('success', 'Order cancelled & stock/balance restored.');
      await fetchOrders();
    } catch (err) {
      notify('error', err.message);
    }
  };

  const handleCreatorAction = async (mode) => {
    const cap =
      mode === 'verify'
        ? AdminCapability.VERIFY_CREATOR
        : mode === 'status'
          ? AdminCapability.TOGGLE_CREATOR_STATUS
          : AdminCapability.SETTLE_CREATOR_PAYOUT;

    if (!canDo(cap)) return;
    const id = creatorAction.creatorId.trim();
    if (!id) {
      notify('error', 'Creator ID is required.');
      return;
    }

    try {
      if (mode === 'verify') {
        await AdminApi.patch(`/api/admin/creators/${id}/verify`, {
          token: session.token,
          tenantId: session.tenantId,
          onRefreshSession: handleRefreshSession,
          body: creatorAction.note.trim()
            ? { note: creatorAction.note.trim() }
            : {}
        });
        notify('success', 'Creator verified.');
      } else if (mode === 'status') {
        await AdminApi.patch(`/api/admin/creators/${id}/status`, {
          token: session.token,
          tenantId: session.tenantId,
          onRefreshSession: handleRefreshSession,
          body: {
            isActive: creatorAction.isActive,
            ...(creatorAction.note.trim()
              ? { reason: creatorAction.note.trim() }
              : {})
          }
        });
        notify(
          'success',
          creatorAction.isActive ? 'Creator activated.' : 'Creator suspended.'
        );
      } else {
        await AdminApi.patch(`/api/admin/creators/${id}/settle-payout`, {
          token: session.token,
          tenantId: session.tenantId,
          onRefreshSession: handleRefreshSession,
          body: {
            settleAllPending: true,
            ...(creatorAction.note.trim()
              ? { reference: creatorAction.note.trim() }
              : {})
          }
        });
        notify('success', 'Creator payout settled.');
      }
      await fetchCreators();
    } catch (err) {
      notify('error', err.message);
    }
  };

  const handleCustomerStatusChange = async (customerId, nextStatus) => {
    if (!canDo(AdminCapability.UPDATE_CUSTOMER_STATUS)) return;
    try {
      await AdminApi.patch(`/api/admin/customers/${customerId}/status`, {
        token: session.token,
        tenantId: session.tenantId,
        onRefreshSession: handleRefreshSession,
        body: {
          accountStatus: nextStatus,
          isBlocked: nextStatus !== 'Active'
        }
      });
      notify('success', `Customer status set to ${nextStatus}.`);
      await fetchCustomers();
    } catch (err) {
      notify('error', err.message);
    }
  };

  const handleSaveSettings = async (e) => {
    e.preventDefault();
    if (!canDo(AdminCapability.MANAGE_PLATFORM_SETTINGS)) return;

    const bps = Number(settings.commissionBps);
    const deliveryPaisa = Number(settings.defaultDeliveryPaisa);

    if (!Number.isFinite(bps) || bps < 0 || bps > 10000) {
      notify('error', 'Commission BPS must be between 0 and 10000.');
      return;
    }
    if (!Number.isFinite(deliveryPaisa) || deliveryPaisa < 0) {
      notify('error', 'Default delivery fee must be a non-negative number.');
      return;
    }

    try {
      await AdminApi.patch('/api/admin/settings', {
        token: session.token,
        tenantId: session.tenantId,
        onRefreshSession: handleRefreshSession,
        body: {
          commissionBps: Math.round(bps),
          defaultDeliveryPaisa: Math.round(deliveryPaisa)
        }
      });
      notify('success', 'Platform settings updated.');
    } catch (err) {
      notify('error', err.message);
    }
  };

  if (!session) {
    return (
      <div style={styles.loginWrap}>
        <form onSubmit={handleLoginSubmit} style={styles.loginCard}>
          <h2 style={{ marginTop: 0 }}>SaaS Admin Portal Login</h2>
          <p style={{ fontSize: '13px', color: '#64748b' }}>
            Sign in with an Admin or SuperAdmin account
          </p>
          {loginError && <div style={styles.errBox}>{loginError}</div>}
          <label style={styles.label}>Admin Email</label>
          <input
            type="email"
            required
            style={styles.input}
            value={loginForm.email}
            onChange={(e) =>
              setLoginForm({ ...loginForm, email: e.target.value })
            }
          />
          <label style={{ ...styles.label, marginTop: '10px' }}>Password</label>
          <input
            type="password"
            required
            style={styles.input}
            value={loginForm.password}
            onChange={(e) =>
              setLoginForm({ ...loginForm, password: e.target.value })
            }
          />
          <label style={{ ...styles.label, marginTop: '10px' }}>Tenant ID</label>
          <input
            type="text"
            style={styles.input}
            value={loginForm.tenantId}
            onChange={(e) =>
              setLoginForm({ ...loginForm, tenantId: e.target.value })
            }
          />
          <button
            type="submit"
            disabled={loginLoading}
            style={styles.primaryBtn}
          >
            {loginLoading ? 'Signing in...' : 'Login'}
          </button>
        </form>
      </div>
    );
  }

  const navItems = [
    { id: 'dashboard', label: 'Dashboard' },
    { id: 'catalog', label: 'Catalog' },
    { id: 'orders', label: 'Orders Queue' },
    { id: 'creators', label: 'Creators & Payouts' },
    { id: 'customers', label: 'Customers' },
    { id: 'audit', label: 'Audit Logs' },
    { id: 'settings', label: 'Settings' }
  ];

  return (
    <div style={styles.shell}>
      <header style={styles.header}>
        <div>
          <strong>Admin Control Center</strong>
          <div style={{ fontSize: '12px', color: '#cbd5e1' }}>
            Role: {session.role} • Tenant: {session.tenantId}
          </div>
        </div>
        <button type="button" onClick={handleLogout} style={styles.logoutBtn}>
          Logout
        </button>
      </header>

      <nav style={styles.navBar}>
        {navItems.map((n) => (
          <button
            key={n.id}
            type="button"
            style={activeTab === n.id ? styles.navActive : styles.navBtn}
            onClick={() => setActiveTab(n.id)}
          >
            {n.label}
          </button>
        ))}
      </nav>

      {toast && (
        <div
          style={{
            ...styles.toast,
            background: toast.type === 'error' ? '#fee2e2' : '#dcfce7',
            color: toast.type === 'error' ? '#991b1b' : '#166534'
          }}
        >
          {toast.text}
        </div>
      )}

      <main style={styles.main}>
        {activeTab === 'dashboard' && (
          <div>
            <div style={styles.filterRow}>
              <input
                type="date"
                style={styles.inputInline}
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
              />
              <input
                type="date"
                style={styles.inputInline}
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
              />
              <button
                type="button"
                style={styles.btn}
                onClick={fetchDashboardStats}
              >
                {statsLoading ? 'Loading...' : 'Apply / Refresh'}
              </button>
              {(startDate || endDate) && (
                <button
                  type="button"
                  style={styles.btn}
                  onClick={() => {
                    setStartDate('');
                    setEndDate('');
                  }}
                >
                  Clear Dates
                </button>
              )}
              {lastUpdated && (
                <small style={{ color: '#64748b' }}>
                  Updated: {lastUpdated}
                </small>
              )}
            </div>

            <div style={styles.statsGrid}>
              {STAT_CARDS.map((card) => (
                <div key={card.key} style={styles.statCard}>
                  <small style={{ color: '#64748b' }}>{card.label}</small>
                  <strong
                    style={{
                      fontSize: '18px',
                      color: '#4c1d95',
                      marginTop: '4px'
                    }}
                  >
                    {card.currency
                      ? formatPaisaAsPkr(stats[card.key])
                      : Number(stats[card.key] || 0)}
                  </strong>
                </div>
              ))}
            </div>
          </div>
        )}

        {activeTab === 'catalog' && (
          <div style={styles.twoCol}>
            <div style={styles.card}>
              <h3 style={{ marginTop: 0 }}>Catalog ({products.length})</h3>
              <div style={{ display: 'flex', gap: '8px', marginBottom: '12px' }}>
                <input
                  style={styles.input}
                  placeholder="Search name or SKU..."
                  value={productSearch}
                  onChange={(e) => setProductSearch(e.target.value)}
                />
                <input
                  style={styles.input}
                  placeholder="Category..."
                  value={productCategory}
                  onChange={(e) => setProductCategory(e.target.value)}
                />
                <button type="button" style={styles.btn} onClick={fetchProducts}>
                  Filter
                </button>
              </div>
              {products.map((p) => (
                <div key={p._id} style={styles.listRow}>
                  <div>
                    <strong>{p.name}</strong> ({p.sku}) — {p.category}
                    <div style={{ fontSize: '12px', color: '#475569' }}>
                      {formatPaisaAsPkr(p.price)} • Stock: {p.stock}
                    </div>
                  </div>
                  <button
                    type="button"
                    style={styles.dangerBtn}
                    onClick={() => handleArchiveProduct(p._id)}
                  >
                    Archive
                  </button>
                </div>
              ))}
            </div>

            <form onSubmit={handleCreateProduct} style={styles.card}>
              <h3 style={{ marginTop: 0 }}>Add Product</h3>
              <input
                style={styles.input}
                placeholder="Creator ID (24-char)"
                value={newProduct.creatorId}
                onChange={(e) =>
                  setNewProduct({ ...newProduct, creatorId: e.target.value })
                }
              />
              <input
                style={{ ...styles.input, marginTop: '8px' }}
                placeholder="Product Name"
                value={newProduct.name}
                onChange={(e) =>
                  setNewProduct({ ...newProduct, name: e.target.value })
                }
              />
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: '1fr 1fr',
                  gap: '8px',
                  marginTop: '8px'
                }}
              >
                <input
                  style={styles.input}
                  placeholder="SKU"
                  value={newProduct.sku}
                  onChange={(e) =>
                    setNewProduct({ ...newProduct, sku: e.target.value })
                  }
                />
                <input
                  style={styles.input}
                  placeholder="Category"
                  value={newProduct.category}
                  onChange={(e) =>
                    setNewProduct({ ...newProduct, category: e.target.value })
                  }
                />
                <input
                  style={styles.input}
                  placeholder="Price (PKR)"
                  value={newProduct.priceRupees}
                  onChange={(e) =>
                    setNewProduct({
                      ...newProduct,
                      priceRupees: e.target.value
                    })
                  }
                />
                <input
                  style={styles.input}
                  placeholder="Stock"
                  type="number"
                  value={newProduct.stock}
                  onChange={(e) =>
                    setNewProduct({ ...newProduct, stock: e.target.value })
                  }
                />
              </div>
              <button type="submit" style={styles.primaryBtn}>
                Create Product
              </button>
            </form>
          </div>
        )}

        {activeTab === 'orders' && (
          <div style={styles.card}>
            <div
              style={{
                display: 'flex',
                gap: '6px',
                flexWrap: 'wrap',
                marginBottom: '12px',
                alignItems: 'center'
              }}
            >
              {[
                'All',
                'Pending',
                'Confirmed',
                'Dispatched',
                'Shipped',
                'Delivered',
                'Cancelled'
              ].map((st) => (
                <button
                  key={st}
                  type="button"
                  style={
                    orderStatusFilter === st ? styles.navActive : styles.navBtn
                  }
                  onClick={() => setOrderStatusFilter(st)}
                >
                  {st}
                </button>
              ))}
              <button type="button" style={styles.btn} onClick={fetchOrders}>
                Refresh
              </button>
            </div>

            {orders.map((o) => {
              const stage = o.orderStatus || o.status || 'Pending';
              const nextSt = OrderWorkflowRules.nextStatusFor(stage);
              const needsCod = OrderWorkflowRules.requiresCodCollection(nextSt);
              const canAdvance =
                OrderWorkflowRules.selectableCurrentStatuses.includes(stage);
              const canCancel = OrderCancellationRules.canCancelStage(stage);

              return (
                <div key={o._id} style={styles.listRow}>
                  <div>
                    <strong>Order #{o.orderNumber || o._id}</strong> — {stage}{' '}
                    ({o.paymentMethod || 'COD'})
                    <div style={{ fontSize: '12px', color: '#475569' }}>
                      Total: {formatPaisaAsPkr(o.totalAmount ?? o.total)}
                    </div>
                    {canAdvance && (
                      <div
                        style={{
                          display: 'flex',
                          gap: '8px',
                          alignItems: 'center',
                          marginTop: '6px',
                          flexWrap: 'wrap'
                        }}
                      >
                        <input
                          style={styles.inputInline}
                          placeholder="Tracking #"
                          value={trackingByOrder[o._id] || ''}
                          onChange={(e) =>
                            setTrackingByOrder({
                              ...trackingByOrder,
                              [o._id]: e.target.value
                            })
                          }
                        />
                        {needsCod && (
                          <label style={{ fontSize: '12px' }}>
                            <input
                              type="checkbox"
                              checked={Boolean(codCollectedByOrder[o._id])}
                              onChange={(e) =>
                                setCodCollectedByOrder({
                                  ...codCollectedByOrder,
                                  [o._id]: e.target.checked
                                })
                              }
                            />{' '}
                            COD Collected
                          </label>
                        )}
                      </div>
                    )}
                    {canCancel && (
                      <div style={{ marginTop: '6px' }}>
                        <input
                          style={styles.inputInline}
                          placeholder="Cancellation reason (optional)"
                          value={cancelReasonByOrder[o._id] || ''}
                          onChange={(e) =>
                            setCancelReasonByOrder({
                              ...cancelReasonByOrder,
                              [o._id]: e.target.value
                            })
                          }
                        />
                      </div>
                    )}
                  </div>

                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                    {canAdvance && (
                      <button
                        type="button"
                        style={styles.btn}
                        onClick={() => handleAdvanceOrder(o)}
                      >
                        → {nextSt}
                      </button>
                    )}
                    {canCancel && (
                      <button
                        type="button"
                        style={styles.dangerBtn}
                        onClick={() => handleCancelOrder(o)}
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {activeTab === 'creators' && (
          <div style={styles.twoCol}>
            <div style={styles.card}>
              <h3 style={{ marginTop: 0 }}>
                Creator Verification, Status & Payout Settlement
              </h3>
              <input
                style={styles.input}
                placeholder="Creator ID (24-char)"
                value={creatorAction.creatorId}
                onChange={(e) =>
                  setCreatorAction({
                    ...creatorAction,
                    creatorId: e.target.value
                  })
                }
              />
              <input
                style={{ ...styles.input, marginTop: '8px' }}
                placeholder="Note / Reason / Payout Reference"
                value={creatorAction.note}
                onChange={(e) =>
                  setCreatorAction({ ...creatorAction, note: e.target.value })
                }
              />
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  marginTop: '8px',
                  fontSize: '13px'
                }}
              >
                <input
                  type="checkbox"
                  checked={creatorAction.isActive}
                  onChange={(e) =>
                    setCreatorAction({
                      ...creatorAction,
                      isActive: e.target.checked
                    })
                  }
                />
                Set Creator Active (when applying status)
              </label>
              <div
                style={{
                  display: 'flex',
                  gap: '8px',
                  marginTop: '12px',
                  flexWrap: 'wrap'
                }}
              >
                <button
                  type="button"
                  style={styles.btn}
                  onClick={() => handleCreatorAction('verify')}
                >
                  Verify Creator
                </button>
                <button
                  type="button"
                  style={styles.btn}
                  onClick={() => handleCreatorAction('status')}
                >
                  Apply Status
                </button>
                <button
                  type="button"
                  style={styles.primaryBtnInline}
                  onClick={() => handleCreatorAction('payout')}
                >
                  Settle Payout
                </button>
              </div>
            </div>

            <div style={styles.card}>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginBottom: '10px'
                }}
              >
                <h3 style={{ margin: 0 }}>Creators ({creators.length})</h3>
                <button type="button" style={styles.btn} onClick={fetchCreators}>
                  Refresh
                </button>
              </div>
              {creators.map((cr) => {
                const pendingAmount =
                  cr.pendingPayout ?? cr.pendingBalance ?? cr.balance ?? 0;
                return (
                  <div key={cr._id} style={styles.listRow}>
                    <div>
                      <strong>
                        {cr.fullName || cr.name || cr.email || cr._id}
                      </strong>
                      <div style={{ fontSize: '12px', color: '#64748b' }}>
                        ID: <code>{cr._id}</code> •{' '}
                        {cr.isActive === false ? 'Inactive' : 'Active'}
                        {cr.isVerified ? ' • Verified' : ''}
                        {Number(pendingAmount) > 0
                          ? ` • Pending: ${formatPaisaAsPkr(pendingAmount)}`
                          : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      style={styles.btn}
                      onClick={() =>
                        setCreatorAction((prev) => ({
                          ...prev,
                          creatorId: cr._id,
                          isActive:
                            cr.isActive === false ? true : Boolean(cr.isActive)
                        }))
                      }
                    >
                      Select
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {activeTab === 'customers' && (
          <div style={styles.card}>
            <h3 style={{ marginTop: 0 }}>Customers ({customers.length})</h3>
            {customers.map((c) => {
              const status =
                c.accountStatus || (c.isBlocked ? 'Suspended' : 'Active');
              return (
                <div key={c._id} style={styles.listRow}>
                  <div>
                    <strong>{c.fullName || c.name || 'Customer'}</strong> (
                    {c.email})
                    <div style={{ fontSize: '12px', color: '#64748b' }}>
                      Status: {status}
                    </div>
                  </div>
                  <select
                    style={styles.inputInline}
                    value={
                      ['Active', 'Suspended', 'Banned'].includes(status)
                        ? status
                        : 'Active'
                    }
                    onChange={(e) =>
                      handleCustomerStatusChange(c._id, e.target.value)
                    }
                  >
                    <option value="Active">Active</option>
                    <option value="Suspended">Suspended</option>
                    <option value="Banned">Banned</option>
                  </select>
                </div>
              );
            })}
          </div>
        )}

        {activeTab === 'audit' && (
          <div style={styles.card}>
            <div style={{ display: 'flex', gap: '8px', marginBottom: '12px' }}>
              <input
                style={styles.input}
                placeholder="Filter by action (e.g. VERIFY_CREATOR)"
                value={auditActionFilter}
                onChange={(e) => setAuditActionFilter(e.target.value)}
              />
              <button type="button" style={styles.btn} onClick={fetchAuditLogs}>
                Search
              </button>
            </div>
            {auditLogs.map((log, idx) => (
              <div key={log._id || idx} style={styles.listRow}>
                <div>
                  <strong>{log.action || 'ACTION'}</strong> — Actor:{' '}
                  {log.actorRole || 'Admin'}
                  <div style={{ fontSize: '12px', color: '#64748b' }}>
                    Target: {log.targetId || '-'} •{' '}
                    {formatDateTime(log.createdAt)}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        {activeTab === 'settings' && (
          <form onSubmit={handleSaveSettings} style={styles.card}>
            <h3 style={{ marginTop: 0 }}>Platform Settings</h3>
            <label style={styles.label}>
              Commission (Basis Points, 0-10000) —{' '}
              <b>{formatBpsAsPercent(settings.commissionBps)}</b>
            </label>
            <input
              type="number"
              min="0"
              max="10000"
              style={styles.input}
              value={settings.commissionBps}
              onChange={(e) =>
                setSettings({ ...settings, commissionBps: e.target.value })
              }
            />
            <label style={{ ...styles.label, marginTop: '10px' }}>
              Default Delivery Fee (Paisa) —{' '}
              <b>{formatPaisaAsPkr(settings.defaultDeliveryPaisa)}</b>
            </label>
            <input
              type="number"
              min="0"
              style={styles.input}
              value={settings.defaultDeliveryPaisa}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  defaultDeliveryPaisa: e.target.value
                })
              }
            />
            <button type="submit" style={styles.primaryBtn}>
              Save Settings
            </button>
          </form>
        )}
      </main>
    </div>
  );
}

const styles = {
  loginWrap: {
    minHeight: '100vh',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: '#f1f5f9',
    padding: '16px',
    fontFamily: 'system-ui, sans-serif'
  },
  loginCard: {
    width: '100%',
    maxWidth: '400px',
    background: '#fff',
    padding: '24px',
    borderRadius: '12px',
    border: '1px solid #e2e8f0'
  },
  errBox: {
    padding: '10px',
    borderRadius: '8px',
    background: '#fee2e2',
    color: '#991b1b',
    fontSize: '13px',
    marginBottom: '12px'
  },
  shell: {
    minHeight: '100vh',
    background: '#f8fafc',
    fontFamily: 'system-ui, sans-serif'
  },
  header: {
    background: '#1e1b4b',
    color: '#fff',
    padding: '12px 20px',
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center'
  },
  logoutBtn: {
    padding: '6px 12px',
    borderRadius: '6px',
    border: '1px solid rgba(255,255,255,0.3)',
    background: 'transparent',
    color: '#fff',
    cursor: 'pointer'
  },
  navBar: {
    display: 'flex',
    gap: '8px',
    overflowX: 'auto',
    padding: '10px 20px',
    background: '#fff',
    borderBottom: '1px solid #e2e8f0'
  },
  navBtn: {
    padding: '7px 14px',
    borderRadius: '8px',
    border: '1px solid #cbd5e1',
    background: '#fff',
    cursor: 'pointer',
    fontSize: '13px',
    fontWeight: 600
  },
  navActive: {
    padding: '7px 14px',
    borderRadius: '8px',
    border: '1px solid #4c1d95',
    background: '#4c1d95',
    color: '#fff',
    cursor: 'pointer',
    fontSize: '13px',
    fontWeight: 600
  },
  toast: {
    margin: '12px 20px 0',
    padding: '10px 14px',
    borderRadius: '8px',
    fontSize: '13px',
    fontWeight: 600
  },
  main: { maxWidth: '1100px', margin: '0 auto', padding: '16px 20px' },
  filterRow: {
    display: 'flex',
    gap: '8px',
    alignItems: 'center',
    flexWrap: 'wrap',
    marginBottom: '14px'
  },
  statsGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))',
    gap: '12px'
  },
  statCard: {
    background: '#fff',
    border: '1px solid #e2e8f0',
    borderRadius: '10px',
    padding: '14px',
    display: 'flex',
    flexDirection: 'column'
  },
  twoCol: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
    gap: '16px'
  },
  card: {
    background: '#fff',
    border: '1px solid #e2e8f0',
    borderRadius: '10px',
    padding: '16px'
  },
  listRow: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: '12px',
    padding: '10px 0',
    borderBottom: '1px solid #f1f5f9'
  },
  label: {
    display: 'block',
    fontSize: '12px',
    fontWeight: 600,
    marginBottom: '4px',
    color: '#475569'
  },
  input: {
    width: '100%',
    padding: '8px 10px',
    borderRadius: '6px',
    border: '1px solid #cbd5e1',
    fontSize: '13px',
    boxSizing: 'border-box'
  },
  inputInline: {
    padding: '7px 10px',
    borderRadius: '6px',
    border: '1px solid #cbd5e1',
    fontSize: '13px'
  },
  btn: {
    padding: '8px 12px',
    borderRadius: '6px',
    border: '1px solid #cbd5e1',
    background: '#fff',
    cursor: 'pointer',
    fontWeight: 600,
    fontSize: '13px'
  },
  dangerBtn: {
    padding: '6px 10px',
    borderRadius: '6px',
    border: '1px solid #fecaca',
    background: '#fef2f2',
    color: '#b91c1c',
    cursor: 'pointer',
    fontWeight: 600,
    fontSize: '12px'
  },
  primaryBtn: {
    marginTop: '14px',
    width: '100%',
    padding: '10px',
    borderRadius: '8px',
    border: 'none',
    background: '#4c1d95',
    color: '#fff',
    fontWeight: 700,
    cursor: 'pointer'
  },
  primaryBtnInline: {
    padding: '8px 14px',
    borderRadius: '6px',
    border: 'none',
    background: '#4c1d95',
    color: '#fff',
    fontWeight: 600,
    fontSize: '13px',
    cursor: 'pointer'
  }
};
