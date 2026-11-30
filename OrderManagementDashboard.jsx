import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  PAYMENT_METHODS,
  ALLOWED_ORDER_TRANSITIONS,
  ALLOWED_PAYMENT_TRANSITIONS,
  ALLOWED_PAYOUT_TRANSITIONS,
  normalizeUpperCode,
  normalizeTenantId,
  parseMajorToMinor,
  formatMinorCurrency,
  evaluateCouponClientSide,
  computeOrderFinancials
} from '../utils/orderCouponUtils';

const INITIAL_COUPONS = [
  {
    _id: '665f1a000000000000000001',
    tenantId: 'tenant-a',
    code: 'EID50',
    description: 'Flat Rs. 1,000 Off (Platform Funded)',
    currency: 'PKR',
    scope: 'Platform',
    creatorId: null,
    fundedBy: 'Platform',
    discountType: 'Fixed',
    discountValue: 100000,
    minOrderAmount: 200000,
    maxDiscount: 0,
    expiryDate: new Date(Date.now() + 86400000 * 30).toISOString(),
    usageLimit: 100,
    perUserLimit: 2,
    usedCount: 1,
    isFirstOrderOnly: false,
    isActive: true
  },
  {
    _id: '665f1a000000000000000002',
    tenantId: 'tenant-a',
    code: 'CREATOR15',
    description: '15% Off up to Rs. 1,500 (Shared 50/50)',
    currency: 'PKR',
    scope: 'Creator',
    creatorId: 'creator_01',
    fundedBy: 'Shared',
    discountType: 'Percentage',
    discountValue: 1500,
    minOrderAmount: 100000,
    maxDiscount: 150000,
    expiryDate: new Date(Date.now() + 86400000 * 30).toISOString(),
    usageLimit: 50,
    perUserLimit: 1,
    usedCount: 0,
    isFirstOrderOnly: false,
    isActive: true
  }
];

export default function OrderManagementDashboard({ apiBaseUrl = '/api/v1' }) {
  const [activeTab, setActiveTab] = useState('checkout');
  const [tenantId, setTenantId] = useState('tenant-a');
  const [toast, setToast] = useState(null);
  const toastTimerRef = useRef(null);

  const [cartItems, setCartItems] = useState([
    {
      productId: 'prod_lawn_01',
      categoryId: 'cat_apparel',
      name: 'Embroidered Lawn Suit',
      variantInfo: 'Medium / Emerald',
      sku: 'LWN-M-EMR',
      fulfillmentType: 'Physical',
      priceAtPurchase: 400000,
      quantity: 2,
      itemDiscount: 50000,
      itemTax: 20000,
      returnedQuantity: 0,
      refundedAmount: 0
    }
  ]);

  const [shippingAddress, setShippingAddress] = useState({
    fullName: 'Ayesha Khan',
    title: 'Home',
    street: 'Street 4, Satellite Town',
    landmark: 'Near Main Park',
    city: 'Bahawalpur',
    state: 'Punjab',
    postalCode: '63100',
    country: 'PK',
    phone: '+92-300-1122334',
    alternatePhone: '',
    deliveryInstructions: 'Call before delivery'
  });

  const [paymentMethod, setPaymentMethod] = useState('JAZZCASH');
  const [deliveryCharges] = useState(25000);
  const [couponInput, setCouponInput] = useState('EID50');
  const [appliedCoupon, setAppliedCoupon] = useState(null);
  const [couponFeedback, setCouponFeedback] = useState(null);

  const [orders, setOrders] = useState([]);
  const [selectedOrderId, setSelectedOrderId] = useState(null);
  const [ledgerEntries, setLedgerEntries] = useState([]);
  const [ledgerFilterOrder, setLedgerFilterOrder] = useState('ALL');
  const [webhookEventId, setWebhookEventId] = useState('JC-EVT-1001');
  const [processedWebhooks, setProcessedWebhooks] = useState(() => new Set());
  const [refundInputMajor, setRefundInputMajor] = useState('3575');
  const [clawbackSettleMajor, setClawbackSettleMajor] = useState('1492.50');

  const notify = useCallback((type, message) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ type, message });
    toastTimerRef.current = setTimeout(() => setToast(null), 4500);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const financials = useMemo(
    () =>
      computeOrderFinancials({
        cartItems,
        deliveryCharges,
        discountAmount: appliedCoupon ? appliedCoupon.discountAmount : 0,
        discountFundedBy: appliedCoupon ? appliedCoupon.fundedBy : 'Platform',
        platformFundedAmount: appliedCoupon
          ? appliedCoupon.platformFundedAmount
          : 0,
        commissionRateBps: 1000
      }),
    [cartItems, deliveryCharges, appliedCoupon]
  );

  const updateCartQuantity = (idx, delta) => {
    setCartItems((prev) =>
      prev
        .map((it, i) =>
          i === idx ? { ...it, quantity: Math.max(0, it.quantity + delta) } : it
        )
        .filter((it) => it.quantity > 0)
    );
    setAppliedCoupon(null);
    setCouponFeedback(null);
  };

  const handleApplyCoupon = () => {
    const code = normalizeUpperCode(couponInput);
    const found = INITIAL_COUPONS.find(
      (c) =>
        c.tenantId === normalizeTenantId(tenantId) &&
        normalizeUpperCode(c.code) === code
    );

    const evalRes = evaluateCouponClientSide({
      coupon: found,
      creatorId: 'creator_01',
      currency: 'PKR',
      cartItems: financials.cartItems,
      subtotal: financials.subtotal,
      isFirstOrder: orders.length === 0
    });

    if (!evalRes.eligible) {
      setAppliedCoupon(null);
      setCouponFeedback({ ok: false, text: evalRes.reason });
      return;
    }

    setAppliedCoupon({
      couponId: found._id,
      code: found.code,
      scope: found.scope,
      discountType: found.discountType,
      discountValue: found.discountValue,
      fundedBy: evalRes.fundedBy,
      platformFundedAmount: evalRes.platformFundedAmount,
      creatorFundedAmount: evalRes.creatorFundedAmount,
      discountAmount: evalRes.discountAmount
    });
    setCouponFeedback({
      ok: true,
      text: `Applied ${found.code}: -${formatMinorCurrency(evalRes.discountAmount)}`
    });
  };

  const handleClearCoupon = () => {
    setAppliedCoupon(null);
    setCouponFeedback(null);
  };

  const handleCreateOrder = async (e) => {
    e.preventDefault();
    if (financials.cartItems.length === 0) {
      notify('error', 'Cart is empty. Add at least one item.');
      return;
    }
    if (
      !shippingAddress.fullName.trim() ||
      !shippingAddress.street.trim() ||
      !shippingAddress.phone.trim()
    ) {
      notify('error', 'Please complete required shipping address fields.');
      return;
    }

    const orderId = `ord_${Date.now()}`;
    const orderNumber = `ORD-SAAS-${String(orders.length + 1).padStart(3, '0')}`;
    const now = new Date().toISOString();

    const newOrder = {
      _id: orderId,
      __v: 0,
      tenantId: normalizeTenantId(tenantId),
      orderNumber,
      idempotencyKey: `idem_${Date.now()}`,
      creatorId: 'creator_01',
      customerId: 'cust_01',
      currency: 'PKR',
      cartItems: financials.cartItems,
      shippingAddress: { ...shippingAddress },
      appliedCoupon: appliedCoupon || {},
      subtotal: financials.subtotal,
      deliveryCharges,
      taxAmount: financials.taxAmount,
      discountAmount: appliedCoupon ? appliedCoupon.discountAmount : 0,
      discountFundedBy: appliedCoupon ? appliedCoupon.fundedBy : 'Platform',
      platformCommission: financials.platformCommission,
      creatorEarnings: financials.creatorEarnings,
      netPlatformCommission: financials.platformCommission,
      netCreatorEarnings: financials.creatorEarnings,
      clawbackAmount: 0,
      clawbackSettledAmount: 0,
      totalAmount: financials.totalAmount,
      refundAmount: 0,
      refundCount: 0,
      paymentMethod,
      paymentStatus: 'Pending',
      paymentReference: '',
      payoutStatus: 'Pending',
      orderStatus: 'Pending',
      isDeleted: false,
      statusHistory: [
        {
          previousStatus: 'None',
          status: 'Pending',
          actorRole: 'Customer',
          note: 'Order created via checkout',
          changedAt: now
        }
      ],
      createdAt: now
    };

    const newLedger = [
      {
        id: `${orderId}:gross`,
        orderNumber,
        entryType: 'ORDER_GROSS_CHARGE',
        direction: 'CREDIT',
        amountMinor: newOrder.totalAmount,
        note: `Order ${orderNumber} total (${paymentMethod})`,
        recordedAt: now
      },
      {
        id: `${orderId}:comm`,
        orderNumber,
        entryType: 'PLATFORM_COMMISSION',
        direction: 'CREDIT',
        amountMinor: newOrder.platformCommission,
        note: 'Platform commission allocation',
        recordedAt: now
      },
      {
        id: `${orderId}:earn`,
        orderNumber,
        entryType: 'CREATOR_EARNING',
        direction: 'CREDIT',
        amountMinor: newOrder.creatorEarnings,
        note: 'Creator gross earnings allocation',
        recordedAt: now
      }
    ];

    if (appliedCoupon?.platformFundedAmount > 0) {
      newLedger.push({
        id: `${orderId}:sub`,
        orderNumber,
        entryType: 'PLATFORM_SUBSIDY',
        direction: 'CREDIT',
        amountMinor: appliedCoupon.platformFundedAmount,
        note: `Platform coupon subsidy (${appliedCoupon.code})`,
        recordedAt: now
      });
    }

    setOrders((prev) => [newOrder, ...prev]);
    setLedgerEntries((prev) => [...newLedger, ...prev]);
    setSelectedOrderId(orderId);
    setActiveTab('orders');
    notify(
      'success',
      `Order ${orderNumber} created! Ready for payment & lifecycle management.`
    );

    if (apiBaseUrl && process.env.NODE_ENV === 'production') {
      fetch(`${apiBaseUrl}/orders/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newOrder)
      }).catch(() => {});
    }
  };

  const selectedOrder =
    orders.find((o) => o._id === selectedOrderId) || orders[0] || null;

  const commitOrderMutation = (transformFn, auditNote) => {
    if (!selectedOrder) return null;
    const baseCopy = {
      ...selectedOrder,
      statusHistory: [...selectedOrder.statusHistory]
    };
    const mutated = transformFn(baseCopy);
    if (!mutated) return null;

    if (mutated.orderStatus !== selectedOrder.orderStatus) {
      mutated.statusHistory.push({
        previousStatus: selectedOrder.orderStatus,
        status: mutated.orderStatus,
        actorRole: 'Admin',
        note: auditNote || `Changed to ${mutated.orderStatus}`,
        changedAt: new Date().toISOString()
      });
    }
    mutated.__v = (selectedOrder.__v || 0) + 1;

    setOrders((prev) =>
      prev.map((ord) => (ord._id === selectedOrder._id ? mutated : ord))
    );
    return mutated;
  };

  const handleSimulateWebhook = (targetStatus) => {
    if (!selectedOrder) return;
    const cleanEventId = webhookEventId.trim();
    if (!cleanEventId) {
      notify('error', 'Please enter a valid Gateway Event ID.');
      return;
    }

    const dedupKey = `${selectedOrder.tenantId}:${selectedOrder.paymentMethod}:${cleanEventId}`;
    if (processedWebhooks.has(dedupKey)) {
      notify(
        'info',
        `Idempotent Replay: Event "${cleanEventId}" was already processed.`
      );
      return;
    }

    const allowed =
      ALLOWED_PAYMENT_TRANSITIONS[selectedOrder.paymentStatus] || [];
    if (!allowed.includes(targetStatus)) {
      notify(
        'error',
        `Invalid payment transition: ${selectedOrder.paymentStatus} -> ${targetStatus}`
      );
      return;
    }

    setProcessedWebhooks((prev) => {
      const next = new Set(prev);
      next.add(dedupKey);
      return next;
    });

    commitOrderMutation((ord) => {
      ord.paymentStatus = targetStatus;
      ord.paymentReference = `${ord.paymentMethod}-TXN-${Math.floor(
        100000 + Math.random() * 900000
      )}`;
      if (targetStatus === 'Paid' && ord.orderStatus === 'Pending') {
        ord.orderStatus = 'Confirmed';
      }
      return ord;
    }, `${selectedOrder.paymentMethod} Webhook (${cleanEventId}) -> ${targetStatus}`);

    if (targetStatus === 'Failed' && selectedOrder.appliedCoupon?.code) {
      setLedgerEntries((l) => [
        {
          id: `rev:${Date.now()}`,
          orderNumber: selectedOrder.orderNumber,
          entryType: 'COUPON_REVERSAL_NOTE',
          direction: 'MEMO',
          amountMinor: selectedOrder.discountAmount,
          note: `Coupon ${selectedOrder.appliedCoupon.code} reversed due to payment failure`,
          recordedAt: new Date().toISOString()
        },
        ...l
      ]);
    }

    notify('success', `Webhook ${cleanEventId} reconciled (${targetStatus}).`);
  };

  const handleRecordRefund = () => {
    if (!selectedOrder) return;
    const addRefundMinor = parseMajorToMinor(refundInputMajor);

    if (!Number.isInteger(addRefundMinor) || addRefundMinor <= 0) {
      notify('error', 'Enter a valid positive refund amount.');
      return;
    }
    const nextRefund = selectedOrder.refundAmount + addRefundMinor;
    if (nextRefund > selectedOrder.totalAmount) {
      notify('error', 'Cumulative refund cannot exceed order totalAmount.');
      return;
    }

    const prevNetComm = selectedOrder.netPlatformCommission;
    const prevNetEarn = selectedOrder.netCreatorEarnings;
    const prevClawback = selectedOrder.clawbackAmount;

    const retained = selectedOrder.totalAmount - nextRefund;
    const nextNetComm =
      selectedOrder.totalAmount > 0
        ? Math.floor(
            (selectedOrder.platformCommission * retained) /
              selectedOrder.totalAmount
          )
        : 0;
    const nextNetEarn =
      selectedOrder.totalAmount > 0
        ? Math.floor(
            (selectedOrder.creatorEarnings * retained) / selectedOrder.totalAmount
          )
        : 0;

    let nextPayoutStatus = selectedOrder.payoutStatus;
    let nextClawback = prevClawback;

    if (selectedOrder.payoutStatus === 'PaidOut') {
      nextClawback = Math.max(
        prevClawback,
        selectedOrder.creatorEarnings - nextNetEarn
      );
      nextPayoutStatus = 'OnHold';
    } else if (nextRefund === selectedOrder.totalAmount) {
      nextPayoutStatus = 'Cancelled';
    } else if (['Eligible', 'Pending'].includes(selectedOrder.payoutStatus)) {
      nextPayoutStatus = 'OnHold';
    }

    commitOrderMutation((ord) => {
      ord.refundAmount = nextRefund;
      ord.refundCount += 1;
      ord.paymentStatus =
        nextRefund === ord.totalAmount ? 'Refunded' : 'PartiallyRefunded';
      ord.netPlatformCommission = nextNetComm;
      ord.netCreatorEarnings = nextNetEarn;
      ord.clawbackAmount = nextClawback;
      ord.payoutStatus = nextPayoutStatus;
      return ord;
    }, `Refund of ${formatMinorCurrency(addRefundMinor)} issued`);

    const now = new Date().toISOString();
    const entries = [
      {
        id: `ref:${Date.now()}:1`,
        orderNumber: selectedOrder.orderNumber,
        entryType: 'REFUND_ISSUED',
        direction: 'DEBIT',
        amountMinor: addRefundMinor,
        note: 'Customer refund issued',
        recordedAt: now
      }
    ];

    if (prevNetComm - nextNetComm > 0) {
      entries.push({
        id: `ref:${Date.now()}:2`,
        orderNumber: selectedOrder.orderNumber,
        entryType: 'COMMISSION_ADJUSTMENT',
        direction: 'DEBIT',
        amountMinor: prevNetComm - nextNetComm,
        note: 'Platform commission proportional reduction',
        recordedAt: now
      });
    }
    if (prevNetEarn - nextNetEarn > 0) {
      entries.push({
        id: `ref:${Date.now()}:3`,
        orderNumber: selectedOrder.orderNumber,
        entryType: 'EARNING_ADJUSTMENT',
        direction: 'DEBIT',
        amountMinor: prevNetEarn - nextNetEarn,
        note: 'Creator net earning proportional reduction',
        recordedAt: now
      });
    }
    if (nextClawback - prevClawback > 0) {
      entries.push({
        id: `ref:${Date.now()}:4`,
        orderNumber: selectedOrder.orderNumber,
        entryType: 'CLAWBACK_DUE',
        direction: 'DEBIT',
        amountMinor: nextClawback - prevClawback,
        note: 'Post-payout clawback due from creator',
        recordedAt: now
      });
    }

    setLedgerEntries((prev) => [...entries, ...prev]);
    notify('success', 'Refund & settlement adjustments recorded.');
  };

  const handleSettleClawback = () => {
    if (!selectedOrder) return;
    const settleMinor = parseMajorToMinor(clawbackSettleMajor);
    const remaining =
      selectedOrder.clawbackAmount - selectedOrder.clawbackSettledAmount;

    if (settleMinor <= 0 || settleMinor > remaining) {
      notify(
        'error',
        `Amount must be between Rs. 0.01 and ${formatMinorCurrency(remaining)}.`
      );
      return;
    }

    commitOrderMutation((ord) => {
      ord.clawbackSettledAmount += settleMinor;
      return ord;
    }, `Clawback settled: ${formatMinorCurrency(settleMinor)}`);

    setLedgerEntries((prev) => [
      {
        id: `clw:${Date.now()}`,
        orderNumber: selectedOrder.orderNumber,
        entryType: 'CLAWBACK_SETTLED',
        direction: 'CREDIT',
        amountMinor: settleMinor,
        note: 'Recovered via next creator payout offset',
        recordedAt: new Date().toISOString()
      },
      ...prev
    ]);
    notify('success', 'Clawback recovery recorded in settlement ledger.');
  };

  const visibleLedgerEntries = useMemo(() => {
    if (ledgerFilterOrder === 'ALL') return ledgerEntries;
    return ledgerEntries.filter((e) => e.orderNumber === ledgerFilterOrder);
  }, [ledgerEntries, ledgerFilterOrder]);

  const creatorNetPosition = useMemo(() => {
    let grossEarned = 0;
    let earningAdjustments = 0;
    let payoutDisbursed = 0;
    let clawbackDue = 0;
    let clawbackSettled = 0;

    for (const e of visibleLedgerEntries) {
      if (e.entryType === 'CREATOR_EARNING') grossEarned += e.amountMinor;
      if (e.entryType === 'EARNING_ADJUSTMENT')
        earningAdjustments += e.amountMinor;
      if (e.entryType === 'PAYOUT_DISBURSED') payoutDisbursed += e.amountMinor;
      if (e.entryType === 'CLAWBACK_DUE') clawbackDue += e.amountMinor;
      if (e.entryType === 'CLAWBACK_SETTLED') clawbackSettled += e.amountMinor;
    }

    const outstandingClawbackMinor = Math.max(0, clawbackDue - clawbackSettled);
    const netSettledBalanceMinor =
      grossEarned -
      earningAdjustments -
      payoutDisbursed -
      outstandingClawbackMinor;

    return {
      grossEarned,
      earningAdjustments,
      payoutDisbursed,
      clawbackDue,
      clawbackSettled,
      outstandingClawbackMinor,
      netSettledBalanceMinor
    };
  }, [visibleLedgerEntries]);

  return (
    <div style={styles.container}>
      <header style={styles.header}>
        <div>
          <h2 style={{ margin: 0 }}>
            Multi-Tenant SaaS Order & Settlement Console
          </h2>
          <small style={{ color: '#64748b' }}>
            Minor-Unit Financial Engine • Optimistic Lock (__v) • JazzCash /
            EasyPaisa / COD
          </small>
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          <label style={{ fontSize: '13px', fontWeight: 600 }}>Tenant:</label>
          <select
            value={tenantId}
            onChange={(e) => {
              setTenantId(e.target.value);
              handleClearCoupon();
            }}
            style={styles.input}
          >
            <option value="tenant-a">tenant-a</option>
            <option value="tenant-b">tenant-b</option>
          </select>
        </div>
      </header>

      {toast && (
        <div
          style={{
            ...styles.toast,
            backgroundColor:
              toast.type === 'error'
                ? '#fee2e2'
                : toast.type === 'info'
                  ? '#e0f2fe'
                  : '#dcfce7',
            color:
              toast.type === 'error'
                ? '#991b1b'
                : toast.type === 'info'
                  ? '#075985'
                  : '#166534'
          }}
        >
          {toast.message}
        </div>
      )}

      <nav style={styles.tabs}>
        <button
          style={activeTab === 'checkout' ? styles.activeTab : styles.tab}
          onClick={() => setActiveTab('checkout')}
        >
          1. Storefront Checkout & Coupons
        </button>
        <button
          style={activeTab === 'orders' ? styles.activeTab : styles.tab}
          onClick={() => setActiveTab('orders')}
        >
          2. Order Lifecycle, Webhooks & Refunds ({orders.length})
        </button>
        <button
          style={activeTab === 'ledger' ? styles.activeTab : styles.tab}
          onClick={() => setActiveTab('ledger')}
        >
          3. Creator Settlement Ledger ({visibleLedgerEntries.length})
        </button>
      </nav>

      {activeTab === 'checkout' && (
        <form onSubmit={handleCreateOrder} style={styles.grid2}>
          <div style={styles.card}>
            <h3 style={styles.cardTitle}>Cart & Shipping Address Snapshot</h3>
            {financials.cartItems.length === 0 ? (
              <p style={{ fontSize: '13px', color: '#64748b' }}>
                Cart is empty.
              </p>
            ) : (
              financials.cartItems.map((item, idx) => (
                <div key={item.productId || idx} style={styles.lineItem}>
                  <div>
                    <strong>{item.name}</strong> ({item.variantInfo})
                    <div style={{ fontSize: '12px', color: '#64748b' }}>
                      SKU: {item.sku} • Qty: {item.quantity} ×{' '}
                      {formatMinorCurrency(item.priceAtPurchase)}
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <strong>{formatMinorCurrency(item.itemSubtotal)}</strong>
                    <div
                      style={{
                        display: 'flex',
                        gap: '4px',
                        justifyContent: 'flex-end'
                      }}
                    >
                      <button
                        type="button"
                        style={styles.smallBtn}
                        onClick={() => updateCartQuantity(idx, -1)}
                      >
                        -1
                      </button>
                      <button
                        type="button"
                        style={styles.smallBtn}
                        onClick={() => updateCartQuantity(idx, 1)}
                      >
                        +1
                      </button>
                    </div>
                  </div>
                </div>
              ))
            )}

            <div style={styles.formGrid}>
              <input
                style={styles.input}
                placeholder="Full Name"
                value={shippingAddress.fullName}
                onChange={(e) =>
                  setShippingAddress({
                    ...shippingAddress,
                    fullName: e.target.value
                  })
                }
              />
              <input
                style={styles.input}
                placeholder="Phone (+92-300-...)"
                value={shippingAddress.phone}
                onChange={(e) =>
                  setShippingAddress({
                    ...shippingAddress,
                    phone: e.target.value
                  })
                }
              />
              <input
                style={styles.input}
                placeholder="Street Address"
                value={shippingAddress.street}
                onChange={(e) =>
                  setShippingAddress({
                    ...shippingAddress,
                    street: e.target.value
                  })
                }
              />
              <input
                style={styles.input}
                placeholder="City"
                value={shippingAddress.city}
                onChange={(e) =>
                  setShippingAddress({
                    ...shippingAddress,
                    city: e.target.value
                  })
                }
              />
            </div>

            <div style={{ marginTop: '14px' }}>
              <label style={{ fontSize: '13px', fontWeight: 600 }}>
                Payment Method:
              </label>
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: '8px',
                  marginTop: '6px'
                }}
              >
                {PAYMENT_METHODS.map((pm) => (
                  <button
                    key={pm}
                    type="button"
                    onClick={() => setPaymentMethod(pm)}
                    style={paymentMethod === pm ? styles.pillActive : styles.pill}
                  >
                    {pm}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div style={styles.card}>
            <h3 style={styles.cardTitle}>Coupon & Financial Split Preview</h3>
            <div style={{ display: 'flex', gap: '8px', marginBottom: '10px' }}>
              <input
                style={{ ...styles.input, flex: 1, textTransform: 'uppercase' }}
                placeholder="Try EID50 or CREATOR15"
                value={couponInput}
                onChange={(e) => setCouponInput(e.target.value)}
              />
              <button
                type="button"
                style={styles.secondaryBtn}
                onClick={handleApplyCoupon}
              >
                Apply Coupon
              </button>
              {appliedCoupon && (
                <button
                  type="button"
                  style={styles.smallBtn}
                  onClick={handleClearCoupon}
                >
                  Clear
                </button>
              )}
            </div>
            {couponFeedback && (
              <div
                style={{
                  fontSize: '13px',
                  marginBottom: '12px',
                  color: couponFeedback.ok ? '#15803d' : '#b91c1c'
                }}
              >
                {couponFeedback.text}
              </div>
            )}

            <div style={styles.summaryRow}>
              <span>Items Subtotal:</span>
              <span>{formatMinorCurrency(financials.subtotal)}</span>
            </div>
            <div style={styles.summaryRow}>
              <span>Delivery Charges:</span>
              <span>{formatMinorCurrency(deliveryCharges)}</span>
            </div>
            <div style={styles.summaryRow}>
              <span>Discount ({appliedCoupon?.fundedBy || 'None'}):</span>
              <span style={{ color: '#15803d' }}>
                -
                {formatMinorCurrency(
                  appliedCoupon ? appliedCoupon.discountAmount : 0
                )}
              </span>
            </div>
            <div
              style={{
                ...styles.summaryRow,
                fontWeight: 700,
                fontSize: '16px',
                borderTop: '1px solid #e2e8f0',
                paddingTop: '8px'
              }}
            >
              <span>Customer Total:</span>
              <span>{formatMinorCurrency(financials.totalAmount)}</span>
            </div>

            <div style={styles.splitBox}>
              <div
                style={{
                  fontSize: '12px',
                  fontWeight: 700,
                  marginBottom: '4px'
                }}
              >
                Backend Settlement Allocation (10% Commission)
              </div>
              <div style={styles.summaryRow}>
                <span>Platform Commission:</span>
                <span>{formatMinorCurrency(financials.platformCommission)}</span>
              </div>
              <div style={styles.summaryRow}>
                <span>Creator Net Earnings:</span>
                <span>{formatMinorCurrency(financials.creatorEarnings)}</span>
              </div>
            </div>

            <button type="submit" style={styles.primaryBtn}>
              Place Order ({paymentMethod})
            </button>
          </div>
        </form>
      )}

      {activeTab === 'orders' && (
        <div>
          {!selectedOrder ? (
            <div style={styles.card}>
              No orders yet. Create an order in Tab 1 to test state machines,
              webhooks, and refunds.
            </div>
          ) : (
            <div style={styles.grid2}>
              <div style={styles.card}>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center'
                  }}
                >
                  <h3 style={styles.cardTitle}>
                    {selectedOrder.orderNumber} (v{selectedOrder.__v})
                  </h3>
                  <select
                    style={styles.input}
                    value={selectedOrder._id}
                    onChange={(e) => setSelectedOrderId(e.target.value)}
                  >
                    {orders.map((o) => (
                      <option key={o._id} value={o._id}>
                        {o.orderNumber} ({o.orderStatus})
                      </option>
                    ))}
                  </select>
                </div>

                <div style={styles.formGrid}>
                  <div>
                    <label style={styles.label}>Order Status</label>
                    <select
                      style={styles.input}
                      value={selectedOrder.orderStatus}
                      onChange={(e) => {
                        const nextStatus = e.target.value;
                        commitOrderMutation((ord) => {
                          ord.orderStatus = nextStatus;
                          if (
                            nextStatus === 'Cancelled' &&
                            ord.payoutStatus !== 'PaidOut'
                          ) {
                            ord.payoutStatus = 'Cancelled';
                          }
                          return ord;
                        }, `Admin updated orderStatus to ${nextStatus}`);
                      }}
                    >
                      {(
                        ALLOWED_ORDER_TRANSITIONS[selectedOrder.orderStatus] ||
                        []
                      ).map((st) => (
                        <option key={st} value={st}>
                          {st}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label style={styles.label}>Payout Status</label>
                    <select
                      style={styles.input}
                      value={selectedOrder.payoutStatus}
                      onChange={(e) => {
                        const nextPayout = e.target.value;
                        commitOrderMutation((ord) => {
                          ord.payoutStatus = nextPayout;
                          return ord;
                        }, `Payout status set to ${nextPayout}`);

                        if (nextPayout === 'PaidOut') {
                          setLedgerEntries((prev) => [
                            {
                              id: `pay:${Date.now()}`,
                              orderNumber: selectedOrder.orderNumber,
                              entryType: 'PAYOUT_DISBURSED',
                              direction: 'DEBIT',
                              amountMinor: selectedOrder.netCreatorEarnings,
                              note: 'Creator payout disbursed',
                              recordedAt: new Date().toISOString()
                            },
                            ...prev
                          ]);
                        }
                      }}
                    >
                      {(
                        ALLOWED_PAYOUT_TRANSITIONS[
                          selectedOrder.payoutStatus
                        ] || []
                      ).map((st) => (
                        <option key={st} value={st}>
                          {st}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div style={styles.sectionBox}>
                  <strong>
                    Gateway Webhook Reconciliation ({selectedOrder.paymentMethod})
                  </strong>
                  <div
                    style={{
                      fontSize: '12px',
                      color: '#475569',
                      margin: '4px 0 8px'
                    }}
                  >
                    Current Payment: <b>{selectedOrder.paymentStatus}</b>{' '}
                    {selectedOrder.paymentReference &&
                      `(${selectedOrder.paymentReference})`}
                  </div>
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                    <input
                      style={{ ...styles.input, width: '140px' }}
                      value={webhookEventId}
                      onChange={(e) => setWebhookEventId(e.target.value)}
                      placeholder="Gateway Event ID"
                    />
                    <button
                      type="button"
                      style={styles.secondaryBtn}
                      onClick={() => handleSimulateWebhook('Processing')}
                    >
                      Processing
                    </button>
                    <button
                      type="button"
                      style={styles.secondaryBtn}
                      onClick={() => handleSimulateWebhook('Paid')}
                    >
                      Mark Paid
                    </button>
                    <button
                      type="button"
                      style={styles.secondaryBtn}
                      onClick={() => handleSimulateWebhook('Failed')}
                    >
                      Mark Failed
                    </button>
                  </div>
                </div>

                <div style={{ marginTop: '14px' }}>
                  <strong style={{ fontSize: '13px' }}>
                    Append-Only Status Audit Trail
                  </strong>
                  <ul style={styles.auditList}>
                    {selectedOrder.statusHistory.map((h, i) => (
                      <li key={i} style={{ marginBottom: '4px' }}>
                        <b>
                          {h.previousStatus} → {h.status}
                        </b>{' '}
                        ({h.actorRole}): {h.note}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>

              <div style={styles.card}>
                <h3 style={styles.cardTitle}>
                  Refunds & Post-Payout Clawback Engine
                </h3>
                <div style={styles.summaryRow}>
                  <span>Order Total:</span>
                  <span>{formatMinorCurrency(selectedOrder.totalAmount)}</span>
                </div>
                <div style={styles.summaryRow}>
                  <span>Refunded So Far ({selectedOrder.refundCount}x):</span>
                  <span style={{ color: '#b91c1c' }}>
                    {formatMinorCurrency(selectedOrder.refundAmount)}
                  </span>
                </div>
                <div style={styles.summaryRow}>
                  <span>Net Creator Earnings:</span>
                  <span>
                    {formatMinorCurrency(selectedOrder.netCreatorEarnings)}
                  </span>
                </div>
                <div style={styles.summaryRow}>
                  <span>Clawback Due / Settled:</span>
                  <span>
                    {formatMinorCurrency(selectedOrder.clawbackAmount)} /{' '}
                    {formatMinorCurrency(selectedOrder.clawbackSettledAmount)}
                  </span>
                </div>

                <div style={styles.sectionBox}>
                  <label style={styles.label}>
                    Issue Partial / Full Refund (PKR Major)
                  </label>
                  <div style={{ display: 'flex', gap: '8px', marginTop: '6px' }}>
                    <input
                      type="number"
                      step="0.01"
                      style={styles.input}
                      value={refundInputMajor}
                      onChange={(e) => setRefundInputMajor(e.target.value)}
                    />
                    <button
                      type="button"
                      style={styles.primaryBtn}
                      onClick={handleRecordRefund}
                    >
                      Process Refund
                    </button>
                  </div>
                </div>

                {selectedOrder.clawbackAmount >
                  selectedOrder.clawbackSettledAmount && (
                  <div style={styles.sectionBox}>
                    <label style={styles.label}>
                      Settle Outstanding Clawback (PKR Major)
                    </label>
                    <div style={{ display: 'flex', gap: '8px', marginTop: '6px' }}>
                      <input
                        type="number"
                        step="0.01"
                        style={styles.input}
                        value={clawbackSettleMajor}
                        onChange={(e) => setClawbackSettleMajor(e.target.value)}
                      />
                      <button
                        type="button"
                        style={styles.secondaryBtn}
                        onClick={handleSettleClawback}
                      >
                        Settle Clawback
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {activeTab === 'ledger' && (
        <div style={styles.card}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '8px',
              marginBottom: '12px'
            }}
          >
            <h3 style={{ ...styles.cardTitle, margin: 0 }}>
              Creator Net Position & Immutable Settlement Ledger
            </h3>
            <select
              style={{ ...styles.input, width: '210px' }}
              value={ledgerFilterOrder}
              onChange={(e) => setLedgerFilterOrder(e.target.value)}
            >
              <option value="ALL">All Orders</option>
              {orders.map((o) => (
                <option key={o._id} value={o.orderNumber}>
                  {o.orderNumber}
                </option>
              ))}
            </select>
          </div>

          <div style={styles.kpiGrid}>
            <div style={styles.kpiBox}>
              <small>Gross Earned</small>
              <strong>
                {formatMinorCurrency(creatorNetPosition.grossEarned)}
              </strong>
            </div>
            <div style={styles.kpiBox}>
              <small>Earning Adjustments</small>
              <strong>
                -{formatMinorCurrency(creatorNetPosition.earningAdjustments)}
              </strong>
            </div>
            <div style={styles.kpiBox}>
              <small>Payouts Disbursed</small>
              <strong>
                -{formatMinorCurrency(creatorNetPosition.payoutDisbursed)}
              </strong>
            </div>
            <div style={styles.kpiBox}>
              <small>Outstanding Clawback</small>
              <strong style={{ color: '#b91c1c' }}>
                -
                {formatMinorCurrency(
                  creatorNetPosition.outstandingClawbackMinor
                )}
              </strong>
            </div>
            <div style={{ ...styles.kpiBox, backgroundColor: '#f0fdf4' }}>
              <small>Net Settled Balance</small>
              <strong style={{ color: '#15803d' }}>
                {formatMinorCurrency(
                  creatorNetPosition.netSettledBalanceMinor
                )}
              </strong>
            </div>
          </div>

          <table style={styles.table}>
            <thead>
              <tr>
                <th style={styles.th}>Order</th>
                <th style={styles.th}>Entry Type</th>
                <th style={styles.th}>Direction</th>
                <th style={styles.th}>Amount</th>
                <th style={styles.th}>Note</th>
              </tr>
            </thead>
            <tbody>
              {visibleLedgerEntries.map((entry) => (
                <tr key={entry.id}>
                  <td style={styles.td}>{entry.orderNumber}</td>
                  <td style={styles.td}>
                    <code>{entry.entryType}</code>
                  </td>
                  <td style={styles.td}>{entry.direction}</td>
                  <td style={styles.td}>
                    {formatMinorCurrency(entry.amountMinor)}
                  </td>
                  <td style={styles.td}>{entry.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

const styles = {
  container: {
    fontFamily: 'system-ui, -apple-system, sans-serif',
    maxWidth: '1080px',
    margin: '0 auto',
    padding: '16px',
    color: '#0f172a'
  },
  header: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: '12px',
    marginBottom: '16px'
  },
  toast: {
    padding: '10px 14px',
    borderRadius: '8px',
    marginBottom: '12px',
    fontSize: '14px',
    fontWeight: 500
  },
  tabs: {
    display: 'flex',
    gap: '8px',
    flexWrap: 'wrap',
    marginBottom: '16px'
  },
  tab: {
    padding: '8px 14px',
    borderRadius: '8px',
    border: '1px solid #cbd5e1',
    background: '#fff',
    cursor: 'pointer',
    fontWeight: 600
  },
  activeTab: {
    padding: '8px 14px',
    borderRadius: '8px',
    border: '1px solid #0f172a',
    background: '#0f172a',
    color: '#fff',
    cursor: 'pointer',
    fontWeight: 600
  },
  grid2: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
    gap: '16px'
  },
  card: {
    background: '#fff',
    border: '1px solid #e2e8f0',
    borderRadius: '12px',
    padding: '16px',
    boxShadow: '0 1px 2px rgba(0,0,0,0.04)'
  },
  cardTitle: {
    marginTop: 0,
    marginBottom: '12px',
    fontSize: '16px'
  },
  lineItem: {
    display: 'flex',
    justifyContent: 'space-between',
    padding: '10px',
    background: '#f8fafc',
    borderRadius: '8px',
    marginBottom: '12px'
  },
  formGrid: {
    display: 'grid',
    gridTemplateColumns: '1fr 1fr',
    gap: '10px'
  },
  input: {
    padding: '8px 10px',
    borderRadius: '6px',
    border: '1px solid #cbd5e1',
    fontSize: '14px',
    width: '100%',
    boxSizing: 'border-box'
  },
  label: {
    display: 'block',
    fontSize: '12px',
    fontWeight: 600,
    marginBottom: '4px',
    color: '#475569'
  },
  pill: {
    padding: '6px 10px',
    borderRadius: '999px',
    border: '1px solid #cbd5e1',
    background: '#fff',
    fontSize: '12px',
    cursor: 'pointer'
  },
  pillActive: {
    padding: '6px 10px',
    borderRadius: '999px',
    border: '1px solid #2563eb',
    background: '#2563eb',
    color: '#fff',
    fontSize: '12px',
    fontWeight: 600,
    cursor: 'pointer'
  },
  summaryRow: {
    display: 'flex',
    justifyContent: 'space-between',
    marginBottom: '6px',
    fontSize: '14px'
  },
  splitBox: {
    marginTop: '12px',
    padding: '10px',
    background: '#f1f5f9',
    borderRadius: '8px'
  },
  sectionBox: {
    marginTop: '14px',
    padding: '12px',
    background: '#f8fafc',
    borderRadius: '8px',
    border: '1px solid #e2e8f0'
  },
  primaryBtn: {
    marginTop: '12px',
    width: '100%',
    padding: '10px',
    borderRadius: '8px',
    border: 'none',
    background: '#16a34a',
    color: '#fff',
    fontWeight: 700,
    cursor: 'pointer'
  },
  secondaryBtn: {
    padding: '8px 12px',
    borderRadius: '6px',
    border: '1px solid #0f172a',
    background: '#0f172a',
    color: '#fff',
    fontSize: '13px',
    fontWeight: 600,
    cursor: 'pointer'
  },
  smallBtn: {
    marginTop: '4px',
    padding: '2px 8px',
    fontSize: '11px',
    borderRadius: '4px',
    border: '1px solid #cbd5e1',
    background: '#fff',
    cursor: 'pointer'
  },
  auditList: {
    fontSize: '12px',
    paddingLeft: '16px',
    color: '#334155',
    marginTop: '6px'
  },
  kpiGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
    gap: '10px',
    marginBottom: '16px'
  },
  kpiBox: {
    padding: '10px',
    borderRadius: '8px',
    border: '1px solid #e2e8f0',
    display: 'flex',
    flexDirection: 'column',
    gap: '4px'
  },
  table: {
    width: '100%',
    borderCollapse: 'collapse',
    fontSize: '13px'
  },
  th: {
    textAlign: 'left',
    padding: '8px',
    borderBottom: '2px solid #e2e8f0',
    background: '#f8fafc'
  },
  td: {
    padding: '8px',
    borderBottom: '1px solid #e2e8f0'
  }
};
