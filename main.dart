import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:http/http.dart' as http;

// ============================================================================
// 1. CONFIGURATION & EXCEPTION LAYER (Further Sub-Parts Included)
// ============================================================================

class ApiException implements Exception {
  final String message;
  final int? statusCode;
  final bool isUnauthorized;

  const ApiException(
    this.message, {
    this.statusCode,
    this.isUnauthorized = false,
  });

  @override
  String toString() => message;
}

class EnvironmentConfig {
  static const String apiUrl = String.fromEnvironment(
    'API_URL',
    defaultValue: 'http://10.0.2.2:5000',
  );

  static const String defaultTenantId = String.fromEnvironment(
    'DEFAULT_TENANT_ID',
    defaultValue: 'default-tenant',
  );

  static String normalizeTenantId(String? rawTenantId) {
    final trimmed = rawTenantId?.trim() ?? '';
    if (trimmed.isEmpty) return defaultTenantId;
    return trimmed;
  }

  static Uri _validatedBaseUri() {
    final trimmed = apiUrl.trim();
    if (trimmed.isEmpty) {
      throw const FormatException('API_URL cannot be empty.');
    }
    final base = Uri.tryParse(trimmed);
    if (base == null ||
        !base.hasAuthority ||
        base.host.isEmpty ||
        !['http', 'https'].contains(base.scheme.toLowerCase())) {
      throw const FormatException('Invalid API_URL configuration.');
    }
    if (kReleaseMode && base.scheme.toLowerCase() != 'https') {
      throw const FormatException('Production API must use HTTPS.');
    }
    return base;
  }

  static String _normalizePath(String path) {
    final clean = path.trim();
    if (clean.isEmpty) {
      return '/';
    }
    return clean.startsWith('/') ? clean : '/$clean';
  }

  static Uri endpoint(String path, {Map<String, String>? queryParameters}) {
    final base = _validatedBaseUri();
    final normalizedPath = _normalizePath(path);
    final basePath = base.path.isEmpty || base.path == '/'
        ? ''
        : (base.path.endsWith('/')
            ? base.path.substring(0, base.path.length - 1)
            : base.path);
    final combinedPath = '$basePath$normalizedPath';
    final cleanQuery = <String, String>{
      ...?base.queryParameters.isEmpty ? null : base.queryParameters,
      if (queryParameters != null)
        for (final entry in queryParameters.entries)
          if (entry.value.trim().isNotEmpty) entry.key: entry.value.trim(),
    };
    return base.replace(
      path: combinedPath,
      queryParameters: cleanQuery.isEmpty ? null : cleanQuery,
    );
  }
}

// ============================================================================
// 2. SESSION, ROLE & TOKEN REFRESH LAYER (Further Sub-Parts Included)
// ============================================================================

enum AdminCapability {
  viewDashboard,
  manageProducts,
  deleteProducts,
  viewOrders,
  updateOrders,
  cancelOrders,
  viewCustomers,
  updateCustomerStatus,
  viewCreators,
  verifyCreator,
  toggleCreatorStatus,
  settleCreatorPayout,
  viewAuditLogs,
  managePlatformSettings,
}

class AdminRoleGuard {
  static bool can(String role, AdminCapability capability) {
    final normalized = AdminSessionData.normalizeRole(role);
    if (normalized.isEmpty) return false;
    final isSuper = normalized == 'SuperAdmin';

    switch (capability) {
      case AdminCapability.viewDashboard:
      case AdminCapability.manageProducts:
      case AdminCapability.deleteProducts:
      case AdminCapability.viewOrders:
      case AdminCapability.updateOrders:
      case AdminCapability.cancelOrders:
      case AdminCapability.viewCustomers:
      case AdminCapability.viewAuditLogs:
        return true;
      case AdminCapability.updateCustomerStatus:
      case AdminCapability.viewCreators:
      case AdminCapability.verifyCreator:
      case AdminCapability.toggleCreatorStatus:
      case AdminCapability.settleCreatorPayout:
      case AdminCapability.managePlatformSettings:
        return isSuper;
    }
  }

  static String denialMessage(AdminCapability capability) {
    switch (capability) {
      case AdminCapability.verifyCreator:
        return 'Only SuperAdmin can verify creators.';
      case AdminCapability.toggleCreatorStatus:
        return 'Only SuperAdmin can change creator account status.';
      case AdminCapability.settleCreatorPayout:
        return 'Only SuperAdmin can settle creator payouts.';
      case AdminCapability.managePlatformSettings:
        return 'Only SuperAdmin can update platform commission and delivery settings.';
      case AdminCapability.updateCustomerStatus:
        return 'Only SuperAdmin can suspend, ban, or restore customer accounts.';
      default:
        return 'Insufficient role permissions for this action.';
    }
  }
}

class AdminSessionData {
  final String token;
  final String refreshToken;
  final String role;
  final String tenantId;

  const AdminSessionData({
    required this.token,
    required this.role,
    this.refreshToken = '',
    this.tenantId = 'default-tenant',
  });

  String get effectiveTenantId => EnvironmentConfig.normalizeTenantId(tenantId);

  bool get isSuperAdmin => normalizeRole(role) == 'SuperAdmin';
  bool get hasAdminRole =>
      normalizeRole(role) == 'Admin' || normalizeRole(role) == 'SuperAdmin';

  bool can(AdminCapability capability) => AdminRoleGuard.can(role, capability);

  AdminSessionData copyWith({
    String? token,
    String? refreshToken,
    String? role,
    String? tenantId,
  }) {
    return AdminSessionData(
      token: token ?? this.token,
      refreshToken: refreshToken ?? this.refreshToken,
      role: role ?? this.role,
      tenantId: tenantId ?? this.tenantId,
    );
  }

  /// Supports both 'SuperAdmin' / 'Admin' and 'SUPER_ADMIN' / 'ADMIN'
  /// (case-insensitively with optional spaces/underscores).
  static String normalizeRole(dynamic rawRole) {
    final value = rawRole?.toString().trim() ?? '';
    if (value.isEmpty) return '';

    final compact = value
        .replaceAll(RegExp(r'[\s_-]+'), '')
        .toLowerCase();

    if (compact == 'superadmin') {
      return 'SuperAdmin';
    }
    if (compact == 'admin') {
      return 'Admin';
    }
    return '';
  }
}

typedef SessionRefreshCallback = Future<AdminSessionData?> Function();
typedef SessionInvalidatedCallback = Future<void> Function();

class TokenRefreshCoordinator {
  static Future<AdminSessionData?>? _inflightRefresh;

  static Future<AdminSessionData?> refreshOnce(
    SessionRefreshCallback? onRefreshSession,
  ) {
    if (onRefreshSession == null) {
      return Future<AdminSessionData?>.value(null);
    }
    if (_inflightRefresh != null) {
      return _inflightRefresh!;
    }
    final future = () async {
      try {
        return await onRefreshSession();
      } catch (_) {
        return null;
      } finally {
        _inflightRefresh = null;
      }
    }();
    _inflightRefresh = future;
    return future;
  }
}

// ============================================================================
// 3. NETWORK & RESPONSE LAYER (Further Sub-Parts Included)
// ============================================================================

class ApiClient {
  static const Duration timeout = Duration(seconds: 20);
  static const int maxResponseBytes = 2 * 1024 * 1024; // 2 MB guard

  static String? _cleanToken(String? token) {
    if (token == null) return null;
    final trimmed = token.trim();
    return trimmed.isEmpty ? null : trimmed;
  }

  static String _resolveTenantHeader(String? tenantId) {
    return EnvironmentConfig.normalizeTenantId(tenantId);
  }

  static Map<String, String> _buildHeaders({
    String? token,
    String? tenantId,
    bool hasJsonBody = false,
  }) {
    final clean = _cleanToken(token);
    final resolvedTenant = _resolveTenantHeader(tenantId);
    return <String, String>{
      'Accept': 'application/json',
      'x-tenant-id': resolvedTenant,
      if (hasJsonBody) 'Content-Type': 'application/json',
      if (clean != null) 'Authorization': 'Bearer $clean',
    };
  }

  static void _ensureResponseSize(http.Response response) {
    if (response.bodyBytes.length > maxResponseBytes) {
      throw const ApiException('Server response exceeded allowed size.');
    }
  }

  static Map<String, dynamic> decodeResponse(http.Response response) {
    _ensureResponseSize(response);
    try {
      if (response.body.trim().isEmpty) {
        return <String, dynamic>{};
      }
      final decoded = jsonDecode(response.body);
      if (decoded is Map<String, dynamic>) {
        return decoded;
      }
      throw const FormatException('Unexpected server response structure.');
    } on FormatException {
      throw const ApiException('Server returned an invalid response.');
    }
  }

  static void ensureSuccess(
    http.Response response, {
    required Set<int> allowedStatusCodes,
    String fallbackError = 'Request failed. Please try again.',
  }) {
    if (allowedStatusCodes.contains(response.statusCode)) {
      return;
    }
    final decoded = _tryDecodeErrorMap(response);
    final serverMessage =
        (decoded['error'] ?? decoded['message'])?.toString().trim();
    final message = (serverMessage != null && serverMessage.isNotEmpty)
        ? serverMessage
        : fallbackError;
    final unauthorized =
        response.statusCode == 401 || response.statusCode == 403;
    throw ApiException(
      message,
      statusCode: response.statusCode,
      isUnauthorized: unauthorized,
    );
  }

  static Map<String, dynamic> _tryDecodeErrorMap(http.Response response) {
    try {
      if (response.body.trim().isEmpty) return <String, dynamic>{};
      final decoded = jsonDecode(response.body);
      return decoded is Map<String, dynamic> ? decoded : <String, dynamic>{};
    } catch (_) {
      return <String, dynamic>{};
    }
  }

  static Future<http.Response> _sendWithRefresh({
    required String? token,
    required Future<http.Response> Function(String? activeToken) send,
    SessionRefreshCallback? onRefreshSession,
    bool allowRefresh = true,
  }) async {
    final initialResponse = await send(token);
    if (!allowRefresh ||
        token == null ||
        token.trim().isEmpty ||
        onRefreshSession == null ||
        initialResponse.statusCode != 401) {
      return initialResponse;
    }
    final refreshed = await TokenRefreshCoordinator.refreshOnce(onRefreshSession);
    if (refreshed == null || refreshed.token.trim().isEmpty) {
      return initialResponse;
    }
    return send(refreshed.token.trim());
  }

  static Future<http.Response> get(
    String path, {
    String? token,
    String? tenantId,
    Map<String, String>? queryParameters,
    SessionRefreshCallback? onRefreshSession,
    bool allowRefresh = true,
  }) {
    return _sendWithRefresh(
      token: token,
      allowRefresh: allowRefresh,
      onRefreshSession: onRefreshSession,
      send: (activeToken) => http
          .get(
            EnvironmentConfig.endpoint(path, queryParameters: queryParameters),
            headers: _buildHeaders(
              token: activeToken,
              tenantId: tenantId,
              hasJsonBody: false,
            ),
          )
          .timeout(timeout),
    );
  }

  static Future<http.Response> post(
    String path, {
    String? token,
    String? tenantId,
    Map<String, dynamic>? body,
    SessionRefreshCallback? onRefreshSession,
    bool allowRefresh = true,
  }) {
    return _sendWithRefresh(
      token: token,
      allowRefresh: allowRefresh,
      onRefreshSession: onRefreshSession,
      send: (activeToken) => http
          .post(
            EnvironmentConfig.endpoint(path),
            headers: _buildHeaders(
              token: activeToken,
              tenantId: tenantId,
              hasJsonBody: true,
            ),
            body: jsonEncode(body ?? <String, dynamic>{}),
          )
          .timeout(timeout),
    );
  }

  static Future<http.Response> patch(
    String path, {
    required String token,
    String? tenantId,
    required Map<String, dynamic> body,
    SessionRefreshCallback? onRefreshSession,
    bool allowRefresh = true,
  }) {
    return _sendWithRefresh(
      token: token,
      allowRefresh: allowRefresh,
      onRefreshSession: onRefreshSession,
      send: (activeToken) => http
          .patch(
            EnvironmentConfig.endpoint(path),
            headers: _buildHeaders(
              token: activeToken,
              tenantId: tenantId,
              hasJsonBody: true,
            ),
            body: jsonEncode(body),
          )
          .timeout(timeout),
    );
  }

  static Future<http.Response> delete(
    String path, {
    required String token,
    String? tenantId,
    Map<String, dynamic>? body,
    SessionRefreshCallback? onRefreshSession,
    bool allowRefresh = true,
  }) {
    return _sendWithRefresh(
      token: token,
      allowRefresh: allowRefresh,
      onRefreshSession: onRefreshSession,
      send: (activeToken) => http
          .delete(
            EnvironmentConfig.endpoint(path),
            headers: _buildHeaders(
              token: activeToken,
              tenantId: tenantId,
              hasJsonBody: body != null,
            ),
            body: body != null ? jsonEncode(body) : null,
          )
          .timeout(timeout),
    );
  }
}

// ============================================================================
// 4. APP ENTRY & SESSION AUTH GATE (Further Sub-Parts Included)
// ============================================================================

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const ProductionAdminApp());
}

class ProductionAdminApp extends StatelessWidget {
  const ProductionAdminApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      debugShowCheckedModeBanner: false,
      title: 'Admin Portal',
      theme: ThemeData(
        colorSchemeSeed: Colors.deepPurple,
        useMaterial3: true,
        inputDecorationTheme: const InputDecorationTheme(
          border: OutlineInputBorder(),
        ),
      ),
      home: const AuthGateScreen(),
    );
  }
}

class AuthGateScreen extends StatefulWidget {
  const AuthGateScreen({super.key});

  @override
  State<AuthGateScreen> createState() => _AuthGateScreenState();
}

class _AuthGateScreenState extends State<AuthGateScreen> {
  static const FlutterSecureStorage _storage = FlutterSecureStorage();
  static const String _tokenStorageKey = 'adminToken';
  static const String _refreshTokenStorageKey = 'adminRefreshToken';
  static const String _roleStorageKey = 'adminRole';
  static const String _tenantStorageKey = 'adminTenantId';

  bool _isRestoring = true;
  bool _isLoggingOut = false;
  AdminSessionData? _session;
  int _sessionEpoch = 0;

  @override
  void initState() {
    super.initState();
    _restoreSession();
  }

  Future<AdminSessionData?> _readStoredSession() async {
    final rawToken = await _storage.read(key: _tokenStorageKey);
    final rawRefresh = await _storage.read(key: _refreshTokenStorageKey);
    final rawRole = await _storage.read(key: _roleStorageKey);
    final rawTenant = await _storage.read(key: _tenantStorageKey);
    final cleanToken = rawToken?.trim() ?? '';
    final cleanRefresh = rawRefresh?.trim() ?? '';
    final cleanRole = AdminSessionData.normalizeRole(rawRole);
    final cleanTenant = EnvironmentConfig.normalizeTenantId(rawTenant);
    if (cleanToken.isEmpty || cleanRole.isEmpty) {
      return null;
    }
    return AdminSessionData(
      token: cleanToken,
      refreshToken: cleanRefresh,
      role: cleanRole,
      tenantId: cleanTenant,
    );
  }

  Future<void> _writeStoredSession(AdminSessionData session) async {
    await _storage.write(key: _tokenStorageKey, value: session.token);
    await _storage.write(key: _roleStorageKey, value: session.role);
    await _storage.write(
      key: _tenantStorageKey,
      value: session.effectiveTenantId,
    );
    if (session.refreshToken.trim().isNotEmpty) {
      await _storage.write(
        key: _refreshTokenStorageKey,
        value: session.refreshToken.trim(),
      );
    } else {
      try {
        await _storage.delete(key: _refreshTokenStorageKey);
      } catch (_) {}
    }
  }

  Future<void> _clearStoredSession() async {
    for (final key in const <String>[
      _tokenStorageKey,
      _refreshTokenStorageKey,
      _roleStorageKey,
      _tenantStorageKey,
    ]) {
      try {
        await _storage.delete(key: key);
      } catch (_) {
        try {
          await _storage.write(key: key, value: '');
        } catch (_) {}
      }
    }
  }

  Future<void> _restoreSession() async {
    try {
      final restored = await _readStoredSession();
      if (!mounted) return;
      setState(() {
        _session = restored;
        _sessionEpoch += 1;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _session = null;
        _sessionEpoch += 1;
      });
    } finally {
      if (mounted) {
        setState(() {
          _isRestoring = false;
        });
      }
    }
  }

  Future<void> _onLoginSuccess(
    String token,
    String role, {
    String refreshToken = '',
    String tenantId = '',
  }) async {
    final cleanToken = token.trim();
    final cleanRefresh = refreshToken.trim();
    final cleanRole = AdminSessionData.normalizeRole(role);
    final cleanTenant = EnvironmentConfig.normalizeTenantId(tenantId);
    if (cleanToken.isEmpty) {
      throw const ApiException('Server returned an empty token.');
    }
    if (cleanRole.isEmpty) {
      throw const ApiException('This account does not have admin access.');
    }
    final nextSession = AdminSessionData(
      token: cleanToken,
      refreshToken: cleanRefresh,
      role: cleanRole,
      tenantId: cleanTenant,
    );
    await _writeStoredSession(nextSession);
    if (!mounted) return;
    TextInput.finishAutofillContext(shouldSave: true);
    setState(() {
      _session = nextSession;
      _sessionEpoch += 1;
    });
  }

  Future<AdminSessionData?> _refreshSessionToken() async {
    final current = _session;
    if (current == null || current.refreshToken.trim().isEmpty) {
      return null;
    }
    final response = await ApiClient.post(
      '/api/auth/refresh',
      token: current.token,
      tenantId: current.effectiveTenantId,
      allowRefresh: false,
      body: <String, dynamic>{
        'refreshToken': current.refreshToken.trim(),
        'tenantId': current.effectiveTenantId,
      },
    );
    final decoded = ApiClient.decodeResponse(response);
    if (response.statusCode != 200) {
      return null;
    }
    final nextToken =
        (decoded['token'] ?? decoded['accessToken'])?.toString().trim() ?? '';
    if (nextToken.isEmpty) return null;
    final nextRefresh =
        decoded['refreshToken']?.toString().trim().isNotEmpty == true
            ? decoded['refreshToken'].toString().trim()
            : current.refreshToken.trim();
    final nextRole = AdminSessionData.normalizeRole(decoded['role']).isNotEmpty
        ? AdminSessionData.normalizeRole(decoded['role'])
        : current.role;
    final nextTenant = EnvironmentConfig.normalizeTenantId(
      (decoded['tenantId'] ?? decoded['tenant'] ?? current.effectiveTenantId)
          ?.toString(),
    );

    final updated = current.copyWith(
      token: nextToken,
      refreshToken: nextRefresh,
      role: nextRole,
      tenantId: nextTenant,
    );
    await _writeStoredSession(updated);
    if (mounted) {
      setState(() {
        _session = updated;
      });
    }
    return updated;
  }

  Future<void> _onLogout({bool skipServerRevoke = false}) async {
    if (_isLoggingOut) return;
    final oldToken = _session?.token;
    final oldTenant = _session?.effectiveTenantId;
    if (oldToken == null && !_isRestoring) return;

    setState(() {
      _isLoggingOut = true;
      _sessionEpoch += 1;
    });

    if (!skipServerRevoke && oldToken != null && oldToken.isNotEmpty) {
      try {
        await ApiClient.post(
          '/api/auth/logout',
          token: oldToken,
          tenantId: oldTenant,
          allowRefresh: false,
        );
      } catch (_) {}
    }

    await _clearStoredSession();

    if (!mounted) return;
    setState(() {
      _session = null;
      _isLoggingOut = false;
    });
  }

  @override
  Widget build(BuildContext context) {
    if (_isRestoring || _isLoggingOut) {
      return _SessionTransitionScaffold(
        label: _isLoggingOut ? 'Signing out...' : 'Restoring session...',
      );
    }
    if (_session == null) {
      return AdminLoginScreen(onLoginSuccess: _onLoginSuccess);
    }
    return AdminDashboardScreen(
      key: ValueKey('session_$_sessionEpoch'),
      session: _session!,
      onRefreshSession: _refreshSessionToken,
      onLogout: () => _onLogout(skipServerRevoke: false),
      onSessionInvalidated: () => _onLogout(skipServerRevoke: true),
    );
  }
}

class _SessionTransitionScaffold extends StatelessWidget {
  final String label;
  const _SessionTransitionScaffold({required this.label});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const CircularProgressIndicator(),
            const SizedBox(height: 16),
            Text(
              label,
              style: Theme.of(context).textTheme.bodyMedium,
            ),
          ],
        ),
      ),
    );
  }
}

// ============================================================================
// 5. LOGIN SCREEN & SUB-COMPONENTS (Further Sub-Parts Included)
// ============================================================================

class _LoginValidators {
  static final RegExp _emailRegex = RegExp(r'^[^\s@]+@[^\s@]+\.[^\s@]+$');
  static final RegExp _tenantRegex = RegExp(r'^[a-zA-Z0-9_-]{2,64}$');

  static String? validateEmail(String? value) {
    final trimmed = value?.trim() ?? '';
    if (trimmed.isEmpty) return 'Email is required.';
    if (trimmed.length > 254 || !_emailRegex.hasMatch(trimmed)) {
      return 'Enter a valid email.';
    }
    return null;
  }

  static String? validatePassword(String? value) {
    if (value == null || value.isEmpty) return 'Password is required.';
    if (utf8.encode(value).length > 72) return 'Password is too long.';
    if (value.length < 8) return 'Password must be at least 8 characters.';
    return null;
  }

  static String? validateTenantId(String? value) {
    final trimmed = value?.trim() ?? '';
    if (trimmed.isEmpty) return null; // defaults to default-tenant
    if (!_tenantRegex.hasMatch(trimmed)) {
      return 'Tenant ID can only use letters, numbers, - or _.';
    }
    return null;
  }
}

class AdminLoginScreen extends StatefulWidget {
  final Future<void> Function(
    String token,
    String role, {
    String refreshToken,
    String tenantId,
  }) onLoginSuccess;

  const AdminLoginScreen({
    super.key,
    required this.onLoginSuccess,
  });

  @override
  State<AdminLoginScreen> createState() => _AdminLoginScreenState();
}

class _AdminLoginScreenState extends State<AdminLoginScreen> {
  final _formKey = GlobalKey<FormState>();
  final _emailController = TextEditingController();
  final _passwordController = TextEditingController();
  final _tenantController =
      TextEditingController(text: EnvironmentConfig.defaultTenantId);

  bool _isLoading = false;
  bool _hidePassword = true;
  String _errorMessage = '';

  @override
  void dispose() {
    _emailController.dispose();
    _passwordController.dispose();
    _tenantController.dispose();
    super.dispose();
  }

  String _mapUnexpectedError(Object error) {
    if (error is TimeoutException) {
      return 'Connection timed out. Try again.';
    }
    if (error is ApiException) {
      return error.message;
    }
    if (error is FormatException) {
      return error.message;
    }
    return 'Network or secure storage error. Please try again.';
  }

  Future<void> _login() async {
    if (_isLoading) return;
    if (!_formKey.currentState!.validate()) return;

    final cleanTenant =
        EnvironmentConfig.normalizeTenantId(_tenantController.text);

    setState(() {
      _isLoading = true;
      _errorMessage = '';
    });

    try {
      final response = await ApiClient.post(
        '/api/admin/login',
        tenantId: cleanTenant,
        allowRefresh: false,
        body: <String, dynamic>{
          'email': _emailController.text.trim().toLowerCase(),
          'password': _passwordController.text,
          'tenantId': cleanTenant,
        },
      );
      final data = ApiClient.decodeResponse(response);
      ApiClient.ensureSuccess(
        response,
        allowedStatusCodes: const <int>{200},
        fallbackError: 'Login failed. Please try again.',
      );

      final token = data['token'];
      final refreshToken = data['refreshToken']?.toString().trim() ?? '';
      final role = data['role'] ??
          (data['user'] is Map ? (data['user'] as Map)['role'] : null);
      final responseTenant = EnvironmentConfig.normalizeTenantId(
        (data['tenantId'] ?? data['tenant'] ?? cleanTenant)?.toString(),
      );

      if (token is! String || token.trim().isEmpty) {
        throw const ApiException('Server returned an invalid login token.');
      }
      final normalizedRole = AdminSessionData.normalizeRole(role);
      if (normalizedRole.isEmpty) {
        throw const ApiException('This account does not have admin access.');
      }

      await widget.onLoginSuccess(
        token,
        normalizedRole,
        refreshToken: refreshToken,
        tenantId: responseTenant,
      );
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _errorMessage = _mapUnexpectedError(error);
      });
    } finally {
      if (mounted) {
        setState(() {
          _isLoading = false;
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Admin Login')),
      body: Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 450),
            child: AutofillGroup(
              child: Form(
                key: _formKey,
                child: Column(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    const _LoginHeader(),
                    const SizedBox(height: 24),
                    _LoginErrorBanner(message: _errorMessage),
                    _EmailInputField(
                      controller: _emailController,
                      enabled: !_isLoading,
                    ),
                    const SizedBox(height: 16),
                    _PasswordInputField(
                      controller: _passwordController,
                      enabled: !_isLoading,
                      obscureText: _hidePassword,
                      onToggleVisibility: () {
                        setState(() {
                          _hidePassword = !_hidePassword;
                        });
                      },
                      onSubmitted: _login,
                    ),
                    const SizedBox(height: 16),
                    TextFormField(
                      controller: _tenantController,
                      enabled: !_isLoading,
                      textInputAction: TextInputAction.done,
                      onFieldSubmitted: (_) => _login(),
                      decoration: const InputDecoration(
                        labelText: 'Tenant ID',
                        helperText: 'Default: default-tenant',
                        prefixIcon: Icon(Icons.apartment_outlined),
                      ),
                      validator: _LoginValidators.validateTenantId,
                    ),
                    const SizedBox(height: 24),
                    _LoginSubmitButton(
                      isLoading: _isLoading,
                      onPressed: _login,
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _LoginHeader extends StatelessWidget {
  const _LoginHeader();

  @override
  Widget build(BuildContext context) {
    return Column(
      children: [
        const Icon(
          Icons.admin_panel_settings,
          size: 80,
          color: Colors.deepPurple,
        ),
        const SizedBox(height: 8),
        Text(
          'SaaS Control Center',
          style: Theme.of(context).textTheme.titleMedium?.copyWith(
                color: Colors.grey.shade700,
              ),
        ),
      ],
    );
  }
}

class _LoginErrorBanner extends StatelessWidget {
  final String message;
  const _LoginErrorBanner({required this.message});

  @override
  Widget build(BuildContext context) {
    if (message.isEmpty) return const SizedBox.shrink();
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.only(bottom: 16),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: Colors.red.withValues(alpha: 0.08),
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: Colors.red.withValues(alpha: 0.3)),
      ),
      child: Text(
        message,
        style: const TextStyle(color: Colors.red),
        textAlign: TextAlign.center,
      ),
    );
  }
}

class _EmailInputField extends StatelessWidget {
  final TextEditingController controller;
  final bool enabled;

  const _EmailInputField({
    required this.controller,
    required this.enabled,
  });

  @override
  Widget build(BuildContext context) {
    return TextFormField(
      controller: controller,
      enabled: enabled,
      keyboardType: TextInputType.emailAddress,
      textInputAction: TextInputAction.next,
      autofillHints: const <String>[
        AutofillHints.username,
        AutofillHints.email,
      ],
      decoration: const InputDecoration(
        labelText: 'Admin Email',
        prefixIcon: Icon(Icons.email_outlined),
      ),
      validator: _LoginValidators.validateEmail,
    );
  }
}

class _PasswordInputField extends StatelessWidget {
  final TextEditingController controller;
  final bool enabled;
  final bool obscureText;
  final VoidCallback onToggleVisibility;
  final VoidCallback onSubmitted;

  const _PasswordInputField({
    required this.controller,
    required this.enabled,
    required this.obscureText,
    required this.onToggleVisibility,
    required this.onSubmitted,
  });

  @override
  Widget build(BuildContext context) {
    return TextFormField(
      controller: controller,
      enabled: enabled,
      obscureText: obscureText,
      textInputAction: TextInputAction.next,
      autofillHints: const <String>[AutofillHints.password],
      onFieldSubmitted: (_) => onSubmitted(),
      decoration: InputDecoration(
        labelText: 'Password',
        prefixIcon: const Icon(Icons.lock_outline),
        suffixIcon: IconButton(
          onPressed: enabled ? onToggleVisibility : null,
          icon: Icon(obscureText ? Icons.visibility : Icons.visibility_off),
        ),
      ),
      validator: _LoginValidators.validatePassword,
    );
  }
}

class _LoginSubmitButton extends StatelessWidget {
  final bool isLoading;
  final VoidCallback onPressed;

  const _LoginSubmitButton({
    required this.isLoading,
    required this.onPressed,
  });

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: double.infinity,
      height: 50,
      child: ElevatedButton(
        onPressed: isLoading ? null : onPressed,
        child: isLoading
            ? const SizedBox(
                width: 22,
                height: 22,
                child: CircularProgressIndicator(
                  strokeWidth: 2,
                  color: Colors.white,
                ),
              )
            : const Text('Login'),
      ),
    );
  }
}

// ============================================================================
// 6. DASHBOARD DATE RANGE FILTER MODEL & SHARED FORMATTERS (Further Sub-Parts)
// ============================================================================

class _DashboardDateRange {
  final DateTime? startDate;
  final DateTime? endDate;

  const _DashboardDateRange({
    this.startDate,
    this.endDate,
  });

  static const _DashboardDateRange empty = _DashboardDateRange();

  bool get isEmpty => startDate == null && endDate == null;
  bool get hasAny => startDate != null || endDate != null;

  _DashboardDateRange copyWith({
    DateTime? startDate,
    DateTime? endDate,
    bool clearStart = false,
    bool clearEnd = false,
  }) {
    return _DashboardDateRange(
      startDate: clearStart ? null : (startDate ?? this.startDate),
      endDate: clearEnd ? null : (endDate ?? this.endDate),
    );
  }

  static DateTime _dayOnly(DateTime date) {
    return DateTime(date.year, date.month, date.day);
  }

  static DateTime clampToBounds(
    DateTime candidate, {
    required DateTime firstDate,
    required DateTime lastDate,
  }) {
    final day = _dayOnly(candidate);
    final minDay = _dayOnly(firstDate);
    final maxDay = _dayOnly(lastDate);
    if (day.isBefore(minDay)) return minDay;
    if (day.isAfter(maxDay)) return maxDay;
    return day;
  }

  static String? validateRange(_DashboardDateRange range) {
    if (range.startDate != null && range.endDate != null) {
      final startDay = _dayOnly(range.startDate!);
      final endDay = _dayOnly(range.endDate!);
      if (startDay.isAfter(endDay)) {
        return 'Start date cannot be after end date.';
      }
    }
    return null;
  }

  static String toUtcStartIso(DateTime date) {
    return DateTime.utc(date.year, date.month, date.day, 0, 0, 0, 0)
        .toIso8601String();
  }

  static String toUtcEndIso(DateTime date) {
    return DateTime.utc(date.year, date.month, date.day, 23, 59, 59, 999)
        .toIso8601String();
  }

  Map<String, String> toQueryParameters() {
    final params = <String, String>{};
    if (startDate != null) {
      params['startDate'] = toUtcStartIso(startDate!);
    }
    if (endDate != null) {
      params['endDate'] = toUtcEndIso(endDate!);
    }
    return params;
  }
}

class _DashboardFormatters {
  static String groupDigits(String value) {
    final negative = value.startsWith('-');
    final digits = negative ? value.substring(1) : value;
    final result = StringBuffer();
    for (int i = 0; i < digits.length; i++) {
      if (i > 0 && (digits.length - i) % 3 == 0) {
        result.write(',');
      }
      result.write(digits[i]);
    }
    return '${negative ? '-' : ''}$result';
  }

  static String formatPaisaAsPkr(dynamic amount) {
    int paisa = 0;
    if (amount is int) {
      paisa = amount;
    } else if (amount is num && amount.isFinite) {
      paisa = amount.toInt();
    } else if (amount != null) {
      paisa = int.tryParse(amount.toString().trim()) ?? 0;
    }
    final negative = paisa < 0;
    final absolute = paisa.abs();
    final rupees = absolute ~/ 100;
    final remainingPaisa = absolute % 100;
    final sign = negative ? '-' : '';
    return 'Rs. $sign${groupDigits(rupees.toString())}.${remainingPaisa.toString().padLeft(2, '0')}';
  }

  static int safeCount(dynamic value) {
    if (value is int && value >= 0) return value;
    if (value is num && value.isFinite && value >= 0) return value.toInt();
    if (value != null) {
      final parsed = int.tryParse(value.toString().trim());
      if (parsed != null && parsed >= 0) return parsed;
    }
    return 0;
  }

  static String formatServerTime(dynamic rawServerTime) {
    final parsed = DateTime.tryParse(rawServerTime?.toString() ?? '');
    if (parsed == null) return 'Unknown';
    return parsed.toLocal().toString().split('.').first;
  }

  static String formatShortDate(DateTime? date) {
    if (date == null) return 'Any';
    final y = date.year.toString().padLeft(4, '0');
    final m = date.month.toString().padLeft(2, '0');
    final d = date.day.toString().padLeft(2, '0');
    return '$y-$m-$d';
  }
}

// ============================================================================
// 7. DASHBOARD SCREEN & QUICK MODULE LAUNCHERS (Further Sub-Parts Included)
// ============================================================================

class _StatDefinition {
  final String title;
  final String statKey;
  final IconData icon;
  final bool isCurrency;

  const _StatDefinition({
    required this.title,
    required this.statKey,
    required this.icon,
    this.isCurrency = false,
  });
}

class _QuickModuleItem {
  final String title;
  final String subtitle;
  final IconData icon;
  final AdminCapability capability;
  final VoidCallback onTap;

  const _QuickModuleItem({
    required this.title,
    required this.subtitle,
    required this.icon,
    required this.capability,
    required this.onTap,
  });
}

class AdminDashboardScreen extends StatefulWidget {
  final AdminSessionData session;
  final SessionRefreshCallback onRefreshSession;
  final Future<void> Function() onLogout;
  final Future<void> Function() onSessionInvalidated;

  const AdminDashboardScreen({
    super.key,
    required this.session,
    required this.onRefreshSession,
    required this.onLogout,
    required this.onSessionInvalidated,
  });

  @override
  State<AdminDashboardScreen> createState() => _AdminDashboardScreenState();
}

class _AdminDashboardScreenState extends State<AdminDashboardScreen> {
  static const List<_StatDefinition> _statDefinitions = <_StatDefinition>[
    _StatDefinition(
      title: 'Total Creators',
      statKey: 'totalCreators',
      icon: Icons.store,
    ),
    _StatDefinition(
      title: 'Active Creators',
      statKey: 'activeCreators',
      icon: Icons.verified,
    ),
    _StatDefinition(
      title: 'Inactive Creators',
      statKey: 'inactiveCreators',
      icon: Icons.store_mall_directory,
    ),
    _StatDefinition(
      title: 'Total Customers',
      statKey: 'totalCustomers',
      icon: Icons.people,
    ),
    _StatDefinition(
      title: 'Total Products',
      statKey: 'totalProducts',
      icon: Icons.inventory,
    ),
    _StatDefinition(
      title: 'Low Stock',
      statKey: 'lowStockProducts',
      icon: Icons.warning,
    ),
    _StatDefinition(
      title: 'Total Orders',
      statKey: 'totalOrders',
      icon: Icons.shopping_bag,
    ),
    _StatDefinition(
      title: 'Pending Orders',
      statKey: 'pendingOrders',
      icon: Icons.pending_actions,
    ),
    _StatDefinition(
      title: 'Cancelled Orders',
      statKey: 'cancelledOrders',
      icon: Icons.cancel,
    ),
    _StatDefinition(
      title: 'Delivered Orders',
      statKey: 'deliveredOrders',
      icon: Icons.local_shipping,
    ),
    _StatDefinition(
      title: 'Gross Revenue',
      statKey: 'grossRevenue',
      icon: Icons.trending_up,
      isCurrency: true,
    ),
    _StatDefinition(
      title: 'Platform Commission',
      statKey: 'platformProfit',
      icon: Icons.account_balance,
      isCurrency: true,
    ),
    _StatDefinition(
      title: 'Creator Earnings',
      statKey: 'totalCreatorEarnings',
      icon: Icons.storefront,
      isCurrency: true,
    ),
    _StatDefinition(
      title: 'Delivery Charges',
      statKey: 'totalDelivery',
      icon: Icons.delivery_dining,
      isCurrency: true,
    ),
  ];

  Map<String, dynamic> _stats = <String, dynamic>{};
  _DashboardDateRange _dateRange = _DashboardDateRange.empty;
  bool _isLoading = true;
  bool _requestInProgress = false;
  bool _queuedRefresh = false;
  bool _isDisposed = false;
  String _errorMessage = '';
  String _lastUpdatedDateTime = '';

  @override
  void initState() {
    super.initState();
    fetchStats();
  }

  @override
  void dispose() {
    _isDisposed = true;
    super.dispose();
  }

  bool _isCurrentSession(String expectedToken) {
    return !_isDisposed && mounted && widget.session.token == expectedToken;
  }

  bool _guardCapability(AdminCapability capability) {
    if (widget.session.can(capability)) return true;
    _showSnackBar(AdminRoleGuard.denialMessage(capability));
    return false;
  }

  String _formatStatValue(_StatDefinition def) {
    final raw = _stats[def.statKey];
    if (def.isCurrency) {
      return _DashboardFormatters.formatPaisaAsPkr(raw);
    }
    return _DashboardFormatters.safeCount(raw).toString();
  }

  Future<void> fetchStats() async {
    final requestToken = widget.session.token;
    if (!_isCurrentSession(requestToken)) return;
    if (_requestInProgress) {
      _queuedRefresh = true;
      return;
    }

    final rangeError = _DashboardDateRange.validateRange(_dateRange);
    if (rangeError != null) {
      setState(() {
        _errorMessage = rangeError;
        _isLoading = false;
      });
      return;
    }

    _requestInProgress = true;
    _queuedRefresh = false;

    final queryParams = _dateRange.toQueryParameters();

    setState(() {
      _isLoading = true;
      _errorMessage = '';
    });

    try {
      final response = await ApiClient.get(
        '/api/admin/dashboard-stats',
        token: requestToken,
        tenantId: widget.session.effectiveTenantId,
        queryParameters: queryParams.isEmpty ? null : queryParams,
        onRefreshSession: widget.onRefreshSession,
      );
      if (!_isCurrentSession(requestToken)) return;

      if (response.statusCode == 401 || response.statusCode == 403) {
        await widget.onSessionInvalidated();
        return;
      }

      final decoded = ApiClient.decodeResponse(response);
      ApiClient.ensureSuccess(
        response,
        allowedStatusCodes: const <int>{200},
        fallbackError: 'Dashboard request failed.',
      );

      final rawStats = decoded['stats'];
      if (rawStats is! Map) {
        throw const ApiException('Dashboard statistics are missing.');
      }

      final parsedStats = <String, dynamic>{};
      rawStats.forEach((key, value) {
        parsedStats[key.toString()] = value;
      });

      final formattedTime = _DashboardFormatters.formatServerTime(
        decoded['serverTime'],
      );

      if (!_isCurrentSession(requestToken)) return;
      setState(() {
        _stats = parsedStats;
        _lastUpdatedDateTime = formattedTime;
        _errorMessage = '';
      });
    } on TimeoutException {
      if (!_isCurrentSession(requestToken)) return;
      setState(() {
        _errorMessage = 'Connection timed out.';
      });
    } on ApiException catch (error) {
      if (!_isCurrentSession(requestToken)) return;
      if (error.isUnauthorized) {
        await widget.onSessionInvalidated();
        return;
      }
      setState(() {
        _errorMessage = error.message;
      });
    } on FormatException catch (error) {
      if (!_isCurrentSession(requestToken)) return;
      setState(() {
        _errorMessage = error.message;
      });
    } catch (_) {
      if (!_isCurrentSession(requestToken)) return;
      setState(() {
        _errorMessage = 'Network error. Please try again.';
      });
    } finally {
      _requestInProgress = false;
      if (!_isDisposed && mounted) {
        setState(() {
          _isLoading = false;
        });
        if (_queuedRefresh && widget.session.token == requestToken) {
          _queuedRefresh = false;
          unawaited(fetchStats());
        }
      }
    }
  }

  void _showSnackBar(String message) {
    if (_isDisposed || !mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(message)),
    );
  }

  Future<void> _pickStartDate() async {
    if (_isDisposed || !mounted || _isLoading) return;
    final now = DateTime.now();
    final firstDate = DateTime(2020);
    final lastDate = DateTime(now.year + 2);
    final rawInitial = _dateRange.startDate ?? _dateRange.endDate ?? now;
    final initial = _DashboardDateRange.clampToBounds(
      rawInitial,
      firstDate: firstDate,
      lastDate: lastDate,
    );
    final picked = await showDatePicker(
      context: context,
      initialDate: initial,
      firstDate: firstDate,
      lastDate: lastDate,
    );
    if (picked == null || _isDisposed || !mounted) return;

    final candidate = _dateRange.copyWith(startDate: picked);
    final validationError = _DashboardDateRange.validateRange(candidate);
    if (validationError != null) {
      _showSnackBar(validationError);
      return;
    }

    setState(() {
      _dateRange = candidate;
    });
    await fetchStats();
  }

  Future<void> _pickEndDate() async {
    if (_isDisposed || !mounted || _isLoading) return;
    final now = DateTime.now();
    final firstDate = DateTime(2020);
    final lastDate = DateTime(now.year + 2);
    final rawInitial = _dateRange.endDate ?? _dateRange.startDate ?? now;
    final initial = _DashboardDateRange.clampToBounds(
      rawInitial,
      firstDate: firstDate,
      lastDate: lastDate,
    );
    final picked = await showDatePicker(
      context: context,
      initialDate: initial,
      firstDate: firstDate,
      lastDate: lastDate,
    );
    if (picked == null || _isDisposed || !mounted) return;

    final candidate = _dateRange.copyWith(endDate: picked);
    final validationError = _DashboardDateRange.validateRange(candidate);
    if (validationError != null) {
      _showSnackBar(validationError);
      return;
    }

    setState(() {
      _dateRange = candidate;
    });
    await fetchStats();
  }

  Future<void> _clearDateRange() async {
    if (_isDisposed || !mounted || _isLoading || _dateRange.isEmpty) return;
    setState(() {
      _dateRange = _DashboardDateRange.empty;
    });
    await fetchStats();
  }

  Future<void> _openCatalogScreen() async {
    if (!_guardCapability(AdminCapability.manageProducts)) return;
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (context) => ProductCatalogScreen(
          session: widget.session,
          onRefreshSession: widget.onRefreshSession,
          onSessionInvalidated: widget.onSessionInvalidated,
          onStatsChanged: fetchStats,
        ),
      ),
    );
    if (!_isDisposed && mounted) await fetchStats();
  }

  Future<void> _openOrdersQueueScreen() async {
    if (!_guardCapability(AdminCapability.viewOrders)) return;
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (context) => OrdersQueueScreen(
          session: widget.session,
          onRefreshSession: widget.onRefreshSession,
          onSessionInvalidated: widget.onSessionInvalidated,
          onStatsChanged: fetchStats,
        ),
      ),
    );
    if (!_isDisposed && mounted) await fetchStats();
  }

  Future<void> _openCustomersScreen() async {
    if (!_guardCapability(AdminCapability.viewCustomers)) return;
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (context) => CustomersDirectoryScreen(
          session: widget.session,
          onRefreshSession: widget.onRefreshSession,
          onSessionInvalidated: widget.onSessionInvalidated,
          onStatsChanged: fetchStats,
        ),
      ),
    );
    if (!_isDisposed && mounted) await fetchStats();
  }

  Future<void> _openAuditLogsScreen() async {
    if (!_guardCapability(AdminCapability.viewAuditLogs)) return;
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (context) => AuditLogsScreen(
          session: widget.session,
          onRefreshSession: widget.onRefreshSession,
          onSessionInvalidated: widget.onSessionInvalidated,
        ),
      ),
    );
  }

  Future<void> _openPlatformSettingsScreen() async {
    if (!_guardCapability(AdminCapability.managePlatformSettings)) return;
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (context) => PlatformSettingsScreen(
          session: widget.session,
          onRefreshSession: widget.onRefreshSession,
          onSessionInvalidated: widget.onSessionInvalidated,
          onStatsChanged: fetchStats,
        ),
      ),
    );
    if (!_isDisposed && mounted) await fetchStats();
  }

  Future<void> _openCreatorManagementDialog({int initialTab = 0}) async {
    if (!_guardCapability(AdminCapability.viewCreators)) return;
    final outcome = await showDialog<_CreatorManagementOutcome>(
      context: context,
      barrierDismissible: false,
      builder: (context) => CreatorManagementDialog(
        session: widget.session,
        initialTabIndex: initialTab,
        onRefreshSession: widget.onRefreshSession,
        onSessionInvalidated: widget.onSessionInvalidated,
      ),
    );
    if (outcome == null || _isDisposed || !mounted) return;
    if (outcome.succeeded) {
      _showSnackBar(outcome.summaryMessage);
      await fetchStats();
    } else if (outcome.errorMessage.isNotEmpty) {
      _showSnackBar(outcome.errorMessage);
    }
  }

  Future<void> _openAddProductDialog() async {
    if (!_guardCapability(AdminCapability.manageProducts)) return;
    final result = await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (context) => AddProductDialog(
        adminToken: widget.session.token,
        tenantId: widget.session.effectiveTenantId,
        onRefreshSession: widget.onRefreshSession,
      ),
    );
    if (result == true && !_isDisposed && mounted) {
      _showSnackBar('Product created successfully.');
      await fetchStats();
    }
  }

  List<_QuickModuleItem> _buildQuickModules() {
    return <_QuickModuleItem>[
      _QuickModuleItem(
        title: 'Catalog & Stock',
        subtitle: 'Edit stock/price & archive',
        icon: Icons.inventory_2_outlined,
        capability: AdminCapability.manageProducts,
        onTap: () => unawaited(_openCatalogScreen()),
      ),
      _QuickModuleItem(
        title: 'Orders Queue',
        subtitle: 'List, update & cancel orders',
        icon: Icons.list_alt_outlined,
        capability: AdminCapability.viewOrders,
        onTap: () => unawaited(_openOrdersQueueScreen()),
      ),
      _QuickModuleItem(
        title: 'Creators & Payouts',
        subtitle: 'Verify, status & settle payout',
        icon: Icons.storefront_outlined,
        capability: AdminCapability.viewCreators,
        onTap: () => unawaited(_openCreatorManagementDialog(initialTab: 0)),
      ),
      _QuickModuleItem(
        title: 'Customers',
        subtitle: 'Directory & account status',
        icon: Icons.people_outline,
        capability: AdminCapability.viewCustomers,
        onTap: () => unawaited(_openCustomersScreen()),
      ),
      _QuickModuleItem(
        title: 'Audit Logs',
        subtitle: 'Admin & SuperAdmin trail',
        icon: Icons.history_outlined,
        capability: AdminCapability.viewAuditLogs,
        onTap: () => unawaited(_openAuditLogsScreen()),
      ),
      _QuickModuleItem(
        title: 'Platform Settings',
        subtitle: 'Commission & delivery fees',
        icon: Icons.tune_outlined,
        capability: AdminCapability.managePlatformSettings,
        onTap: () => unawaited(_openPlatformSettingsScreen()),
      ),
    ];
  }

  @override
  Widget build(BuildContext context) {
    final hasStats = _stats.isNotEmpty;

    return Scaffold(
      appBar: AppBar(
        title: const Text('Admin Dashboard'),
        actions: [
          IconButton(
            onPressed: () => unawaited(_openCatalogScreen()),
            icon: const Icon(Icons.inventory_2_outlined),
            tooltip: 'Product Catalog',
          ),
          IconButton(
            onPressed: () => unawaited(_openOrdersQueueScreen()),
            icon: const Icon(Icons.shopping_bag_outlined),
            tooltip: 'Orders Queue',
          ),
          if (widget.session.can(AdminCapability.viewCreators))
            IconButton(
              onPressed: () =>
                  unawaited(_openCreatorManagementDialog(initialTab: 0)),
              icon: const Icon(Icons.verified_user),
              tooltip: 'Creator Management',
            ),
          IconButton(
            onPressed: () => unawaited(_openAddProductDialog()),
            icon: const Icon(Icons.add_box),
            tooltip: 'Add Product',
          ),
          IconButton(
            onPressed: () async => await widget.onLogout(),
            icon: const Icon(Icons.logout),
            tooltip: 'Logout',
          ),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: fetchStats,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.all(16),
          children: [
            _RoleSessionBanner(
              role: widget.session.role,
              tenantId: widget.session.effectiveTenantId,
            ),
            _QuickModulesStrip(
              role: widget.session.role,
              modules: _buildQuickModules(),
            ),
            const SizedBox(height: 8),
            _DashboardDateFilterBar(
              dateRange: _dateRange,
              enabled: !_isLoading,
              onPickStart: _pickStartDate,
              onPickEnd: _pickEndDate,
              onClear: _clearDateRange,
            ),
            const SizedBox(height: 8),
            _LastUpdatedBanner(timestamp: _lastUpdatedDateTime),
            if (_isLoading && !hasStats)
              const _DashboardLoadingPlaceholder()
            else if (_errorMessage.isNotEmpty && !hasStats)
              _DashboardErrorView(
                message: _errorMessage,
                onRetry: fetchStats,
              )
            else ...[
              if (_errorMessage.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: Text(
                    'Notice: $_errorMessage',
                    style: const TextStyle(color: Colors.orange),
                  ),
                ),
              if (_isLoading)
                const Padding(
                  padding: EdgeInsets.only(bottom: 12),
                  child: LinearProgressIndicator(),
                ),
              _DashboardStatsGrid(
                items: _statDefinitions
                    .map(
                      (def) => _FormattedStatItem(
                        title: def.title,
                        value: _formatStatValue(def),
                        icon: def.icon,
                      ),
                    )
                    .toList(growable: false),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _QuickModulesStrip extends StatelessWidget {
  final String role;
  final List<_QuickModuleItem> modules;

  const _QuickModulesStrip({
    required this.role,
    required this.modules,
  });

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      height: 82,
      child: ListView.separated(
        scrollDirection: Axis.horizontal,
        itemCount: modules.length,
        separatorBuilder: (_, __) => const SizedBox(width: 8),
        itemBuilder: (context, index) {
          final item = modules[index];
          final allowed = AdminRoleGuard.can(role, item.capability);
          return InkWell(
            onTap: item.onTap,
            borderRadius: BorderRadius.circular(10),
            child: Opacity(
              opacity: allowed ? 1.0 : 0.55,
              child: Container(
                width: 165,
                padding: const EdgeInsets.all(10),
                decoration: BoxDecoration(
                  color: allowed
                      ? Colors.deepPurple.withValues(alpha: 0.06)
                      : Colors.grey.withValues(alpha: 0.1),
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(
                    color: allowed
                        ? Colors.deepPurple.withValues(alpha: 0.25)
                        : Colors.grey.withValues(alpha: 0.3),
                  ),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    Row(
                      children: [
                        Icon(
                          allowed ? item.icon : Icons.lock_outline,
                          size: 16,
                          color: allowed ? Colors.deepPurple : Colors.grey,
                        ),
                        const SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            item.title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.bold,
                            ),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 4),
                    Text(
                      allowed ? item.subtitle : 'SuperAdmin only',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 11, color: Colors.grey),
                    ),
                  ],
                ),
              ),
            ),
          );
        },
      ),
    );
  }
}

class _DashboardDateFilterBar extends StatelessWidget {
  final _DashboardDateRange dateRange;
  final bool enabled;
  final VoidCallback onPickStart;
  final VoidCallback onPickEnd;
  final VoidCallback onClear;

  const _DashboardDateFilterBar({
    required this.dateRange,
    required this.enabled,
    required this.onPickStart,
    required this.onPickEnd,
    required this.onClear,
  });

  @override
  Widget build(BuildContext context) {
    return Card(
      elevation: 1,
      child: Padding(
        padding: const EdgeInsets.all(10),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Expanded(
                  child: _DateChipButton(
                    label:
                        'Start: ${_DashboardFormatters.formatShortDate(dateRange.startDate)}',
                    icon: Icons.calendar_today_outlined,
                    enabled: enabled,
                    onPressed: onPickStart,
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: _DateChipButton(
                    label:
                        'End: ${_DashboardFormatters.formatShortDate(dateRange.endDate)}',
                    icon: Icons.event_outlined,
                    enabled: enabled,
                    onPressed: onPickEnd,
                  ),
                ),
              ],
            ),
            if (dateRange.hasAny)
              _ActiveRangeFooter(
                dateRange: dateRange,
                enabled: enabled,
                onClear: onClear,
              ),
          ],
        ),
      ),
    );
  }
}

class _DateChipButton extends StatelessWidget {
  final String label;
  final IconData icon;
  final bool enabled;
  final VoidCallback onPressed;

  const _DateChipButton({
    required this.label,
    required this.icon,
    required this.enabled,
    required this.onPressed,
  });

  @override
  Widget build(BuildContext context) {
    return OutlinedButton.icon(
      onPressed: enabled ? onPressed : null,
      icon: Icon(icon, size: 16),
      label: Text(
        label,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: const TextStyle(fontSize: 12),
      ),
    );
  }
}

class _ActiveRangeFooter extends StatelessWidget {
  final _DashboardDateRange dateRange;
  final bool enabled;
  final VoidCallback onClear;

  const _ActiveRangeFooter({
    required this.dateRange,
    required this.enabled,
    required this.onClear,
  });

  @override
  Widget build(BuildContext context) {
    final startText = _DashboardFormatters.formatShortDate(dateRange.startDate);
    final endText = _DashboardFormatters.formatShortDate(dateRange.endDate);
    return Padding(
      padding: const EdgeInsets.only(top: 6),
      child: Row(
        children: [
          Expanded(
            child: Text(
              'Filtered range: $startText -> $endText',
              style: const TextStyle(fontSize: 12, color: Colors.deepPurple),
              overflow: TextOverflow.ellipsis,
            ),
          ),
          TextButton.icon(
            onPressed: enabled ? onClear : null,
            icon: const Icon(Icons.close, size: 16),
            label: const Text('Clear', style: TextStyle(fontSize: 12)),
          ),
        ],
      ),
    );
  }
}

class _RoleSessionBanner extends StatelessWidget {
  final String role;
  final String tenantId;

  const _RoleSessionBanner({
    required this.role,
    this.tenantId = 'default-tenant',
  });

  @override
  Widget build(BuildContext context) {
    final normalizedRole = AdminSessionData.normalizeRole(role);
    if (normalizedRole.isEmpty) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Text(
        'Signed in as: $normalizedRole  •  Tenant: ${EnvironmentConfig.normalizeTenantId(tenantId)}',
        style: Theme.of(context).textTheme.bodySmall?.copyWith(
              color: Colors.deepPurple,
              fontWeight: FontWeight.w600,
            ),
      ),
    );
  }
}

class _LastUpdatedBanner extends StatelessWidget {
  final String timestamp;
  const _LastUpdatedBanner({required this.timestamp});

  @override
  Widget build(BuildContext context) {
    if (timestamp.isEmpty) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Text(
        'Last updated: $timestamp',
        style: const TextStyle(color: Colors.grey),
      ),
    );
  }
}

class _DashboardLoadingPlaceholder extends StatelessWidget {
  const _DashboardLoadingPlaceholder();

  @override
  Widget build(BuildContext context) {
    return const Padding(
      padding: EdgeInsets.all(40),
      child: Center(child: CircularProgressIndicator()),
    );
  }
}

class _DashboardErrorView extends StatelessWidget {
  final String message;
  final Future<void> Function() onRetry;

  const _DashboardErrorView({
    required this.message,
    required this.onRetry,
  });

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 32),
      child: Column(
        children: [
          const Icon(Icons.error_outline, color: Colors.red, size: 48),
          const SizedBox(height: 12),
          Text(message, textAlign: TextAlign.center),
          const SizedBox(height: 16),
          ElevatedButton.icon(
            onPressed: () => onRetry(),
            icon: const Icon(Icons.refresh),
            label: const Text('Retry'),
          ),
        ],
      ),
    );
  }
}

class _FormattedStatItem {
  final String title;
  final String value;
  final IconData icon;

  const _FormattedStatItem({
    required this.title,
    required this.value,
    required this.icon,
  });
}

class _DashboardStatsGrid extends StatelessWidget {
  final List<_FormattedStatItem> items;
  const _DashboardStatsGrid({required this.items});

  @override
  Widget build(BuildContext context) {
    return GridView.count(
      shrinkWrap: true,
      physics: const NeverScrollableScrollPhysics(),
      crossAxisCount: 2,
      crossAxisSpacing: 12,
      mainAxisSpacing: 12,
      childAspectRatio: 1.25,
      children: items
          .map(
            (item) => StatCard(
              title: item.title,
              value: item.value,
              icon: item.icon,
            ),
          )
          .toList(growable: false),
    );
  }
}

// ============================================================================
// 8. FEATURE 1 & 10: PRODUCT CATALOG, STOCK/PRICE EDIT & ARCHIVE/DELETE
// ============================================================================

class _CatalogProductItem {
  final String id;
  final String name;
  final String sku;
  final String category;
  final String imageUrl;
  final int priceInPaisa;
  final int stock;
  final String storeName;

  const _CatalogProductItem({
    required this.id,
    required this.name,
    required this.sku,
    required this.category,
    required this.imageUrl,
    required this.priceInPaisa,
    required this.stock,
    required this.storeName,
  });

  bool get isLowStock => stock <= 5;
  bool get isOutOfStock => stock <= 0;

  factory _CatalogProductItem.fromJson(Map<String, dynamic> json) {
    final creatorField = json['creatorId'];
    final creatorMap =
        creatorField is Map ? creatorField : const <dynamic, dynamic>{};
    final rawPrice = json['price'];
    final parsedPrice = rawPrice is int
        ? rawPrice
        : (rawPrice is num && rawPrice.isFinite
            ? rawPrice.toInt()
            : (int.tryParse(rawPrice?.toString().trim() ?? '') ?? 0));
    final rawStock = json['stock'];
    final parsedStock = rawStock is int
        ? rawStock
        : (rawStock is num && rawStock.isFinite
            ? rawStock.toInt()
            : (int.tryParse(rawStock?.toString().trim() ?? '') ?? 0));

    return _CatalogProductItem(
      id: (json['_id'] ?? json['id'] ?? '').toString().trim(),
      name: (json['name'] ?? 'Unnamed Product').toString().trim(),
      sku: (json['sku'] ?? '').toString().trim(),
      category: (json['category'] ?? 'General').toString().trim(),
      imageUrl: (json['imageUrl'] ?? '').toString().trim(),
      priceInPaisa: parsedPrice,
      stock: parsedStock < 0 ? 0 : parsedStock,
      storeName: (creatorMap['storeName'] ?? creatorMap['name'] ?? '')
          .toString()
          .trim(),
    );
  }
}

class _CatalogFilterQuery {
  final String search;
  final String category;
  final String creatorId;

  const _CatalogFilterQuery({
    this.search = '',
    this.category = '',
    this.creatorId = '',
  });

  bool get hasActiveFilters =>
      search.trim().isNotEmpty ||
      category.trim().isNotEmpty ||
      creatorId.trim().isNotEmpty;

  Map<String, String> toQueryParameters() {
    final params = <String, String>{};
    if (search.trim().isNotEmpty) params['search'] = search.trim();
    if (category.trim().isNotEmpty) params['category'] = category.trim();
    if (creatorId.trim().isNotEmpty) params['creatorId'] = creatorId.trim();
    return params;
  }

  static String? validateCreatorIdFilter(String value) {
    final trimmed = value.trim();
    if (trimmed.isEmpty) return null;
    if (!RegExp(r'^[a-fA-F0-9]{24}$').hasMatch(trimmed)) {
      return 'Creator ID filter must be a 24-character ID.';
    }
    return null;
  }
}

class ProductCatalogScreen extends StatefulWidget {
  final AdminSessionData session;
  final SessionRefreshCallback onRefreshSession;
  final Future<void> Function() onSessionInvalidated;
  final Future<void> Function()? onStatsChanged;

  const ProductCatalogScreen({
    super.key,
    required this.session,
    required this.onRefreshSession,
    required this.onSessionInvalidated,
    this.onStatsChanged,
  });

  @override
  State<ProductCatalogScreen> createState() => _ProductCatalogScreenState();
}

class _ProductCatalogScreenState extends State<ProductCatalogScreen> {
  final _searchController = TextEditingController();
  final _categoryController = TextEditingController();
  final _creatorIdController = TextEditingController();

  Timer? _debounceTimer;
  List<_CatalogProductItem> _products = const <_CatalogProductItem>[];
  bool _isLoading = true;
  bool _isDisposed = false;
  int _requestSerial = 0;
  String _errorMessage = '';

  @override
  void initState() {
    super.initState();
    _searchController.addListener(_onSearchChanged);
    unawaited(fetchProducts());
  }

  @override
  void dispose() {
    _isDisposed = true;
    _debounceTimer?.cancel();
    _searchController.removeListener(_onSearchChanged);
    _searchController.dispose();
    _categoryController.dispose();
    _creatorIdController.dispose();
    super.dispose();
  }

  void _onSearchChanged() {
    _debounceTimer?.cancel();
    _debounceTimer = Timer(const Duration(milliseconds: 350), () {
      if (!_isDisposed && mounted) {
        unawaited(fetchProducts());
      }
    });
  }

  _CatalogFilterQuery get _currentQuery => _CatalogFilterQuery(
        search: _searchController.text,
        category: _categoryController.text,
        creatorId: _creatorIdController.text,
      );

  bool _isLatestRequest(int serial, String expectedToken) {
    return !_isDisposed &&
        mounted &&
        serial == _requestSerial &&
        widget.session.token == expectedToken;
  }

  void _showSnack(String msg) {
    if (!_isDisposed && mounted) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
    }
  }

  Future<void> fetchProducts() async {
    final requestToken = widget.session.token;
    if (_isDisposed || !mounted || requestToken.trim().isEmpty) return;

    final query = _currentQuery;
    final creatorFilterError =
        _CatalogFilterQuery.validateCreatorIdFilter(query.creatorId);
    if (creatorFilterError != null) {
      setState(() {
        _errorMessage = creatorFilterError;
        _isLoading = false;
      });
      return;
    }

    final serial = ++_requestSerial;
    final queryParams = query.toQueryParameters();

    setState(() {
      _isLoading = true;
      _errorMessage = '';
    });

    try {
      final response = await ApiClient.get(
        '/api/products',
        token: requestToken,
        tenantId: widget.session.effectiveTenantId,
        queryParameters: queryParams.isEmpty ? null : queryParams,
        onRefreshSession: widget.onRefreshSession,
      );
      if (!_isLatestRequest(serial, requestToken)) return;

      if (response.statusCode == 401 || response.statusCode == 403) {
        await widget.onSessionInvalidated();
        return;
      }

      final decoded = ApiClient.decodeResponse(response);
      ApiClient.ensureSuccess(
        response,
        allowedStatusCodes: const <int>{200},
        fallbackError: 'Failed to load products.',
      );

      final rawList = decoded['products'];
      if (rawList is! List) {
        throw const ApiException('Product list is missing in server response.');
      }

      final parsed = <_CatalogProductItem>[];
      for (final item in rawList) {
        if (item is Map<String, dynamic>) {
          parsed.add(_CatalogProductItem.fromJson(item));
        } else if (item is Map) {
          parsed.add(
            _CatalogProductItem.fromJson(
              item.map((k, v) => MapEntry(k.toString(), v)),
            ),
          );
        }
      }

      if (!_isLatestRequest(serial, requestToken)) return;
      setState(() {
        _products = parsed;
        _errorMessage = '';
      });
    } on TimeoutException {
      if (!_isLatestRequest(serial, requestToken)) return;
      setState(() => _errorMessage = 'Catalog request timed out.');
    } on ApiException catch (error) {
      if (!_isLatestRequest(serial, requestToken)) return;
      if (error.isUnauthorized) {
        await widget.onSessionInvalidated();
        return;
      }
      setState(() => _errorMessage = error.message);
    } on FormatException catch (error) {
      if (!_isLatestRequest(serial, requestToken)) return;
      setState(() => _errorMessage = error.message);
    } catch (_) {
      if (!_isLatestRequest(serial, requestToken)) return;
      setState(() => _errorMessage = 'Network error while loading products.');
    } finally {
      if (!_isDisposed && mounted && serial == _requestSerial) {
        setState(() => _isLoading = false);
      }
    }
  }

  Future<void> _resetFilters() async {
    if (_isDisposed || !mounted) return;
    _debounceTimer?.cancel();
    _searchController.clear();
    _categoryController.clear();
    _creatorIdController.clear();
    await fetchProducts();
  }

  Future<void> _openCreateProductFromCatalog() async {
    if (_isDisposed || !mounted) return;
    final created = await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (context) => AddProductDialog(
        adminToken: widget.session.token,
        tenantId: widget.session.effectiveTenantId,
        onRefreshSession: widget.onRefreshSession,
      ),
    );
    if (created == true && !_isDisposed && mounted) {
      _showSnack('Product created successfully.');
      await fetchProducts();
      if (!_isDisposed && mounted && widget.onStatsChanged != null) {
        await widget.onStatsChanged!();
      }
    }
  }

  Future<void> _openEditStockPriceDialog(_CatalogProductItem product) async {
    if (_isDisposed || !mounted || product.id.isEmpty) return;
    final updated = await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (context) => _EditProductStockPriceDialog(
        product: product,
        adminToken: widget.session.token,
        tenantId: widget.session.effectiveTenantId,
        onRefreshSession: widget.onRefreshSession,
        onSessionInvalidated: widget.onSessionInvalidated,
      ),
    );
    if (updated == true && !_isDisposed && mounted) {
      _showSnack('${product.name} updated.');
      await fetchProducts();
      if (!_isDisposed && mounted && widget.onStatsChanged != null) {
        await widget.onStatsChanged!();
      }
    }
  }

  Future<void> _openDeleteArchiveDialog(_CatalogProductItem product) async {
    if (_isDisposed || !mounted || product.id.isEmpty) return;
    final deleted = await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (context) => _DeleteArchiveProductDialog(
        product: product,
        adminToken: widget.session.token,
        tenantId: widget.session.effectiveTenantId,
        onRefreshSession: widget.onRefreshSession,
        onSessionInvalidated: widget.onSessionInvalidated,
      ),
    );
    if (deleted == true && !_isDisposed && mounted) {
      _showSnack('${product.name} archived/deleted.');
      await fetchProducts();
      if (!_isDisposed && mounted && widget.onStatsChanged != null) {
        await widget.onStatsChanged!();
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final query = _currentQuery;

    return Scaffold(
      appBar: AppBar(
        title: const Text('Product Catalog'),
        actions: [
          IconButton(
            onPressed: () => unawaited(_openCreateProductFromCatalog()),
            icon: const Icon(Icons.add_box),
            tooltip: 'Add Product',
          ),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: fetchProducts,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.all(16),
          children: [
            _CatalogFilterPanel(
              searchController: _searchController,
              categoryController: _categoryController,
              creatorIdController: _creatorIdController,
              enabled: !_isLoading,
              hasActiveFilters: query.hasActiveFilters,
              onApplyFilters: () => unawaited(fetchProducts()),
              onResetFilters: () => unawaited(_resetFilters()),
            ),
            const SizedBox(height: 12),
            if (_isLoading && _products.isEmpty)
              const _CatalogLoadingView()
            else if (_errorMessage.isNotEmpty && _products.isEmpty)
              _CatalogErrorView(
                message: _errorMessage,
                onRetry: () => unawaited(fetchProducts()),
              )
            else ...[
              if (_errorMessage.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(bottom: 10),
                  child: Text(
                    'Notice: $_errorMessage',
                    style: const TextStyle(color: Colors.orange),
                  ),
                ),
              if (_isLoading)
                const Padding(
                  padding: EdgeInsets.only(bottom: 10),
                  child: LinearProgressIndicator(),
                ),
              if (_products.isEmpty)
                _CatalogEmptyView(
                  hasActiveFilters: query.hasActiveFilters,
                  onReset: () => unawaited(_resetFilters()),
                )
              else
                ..._products.map(
                  (product) => _CatalogProductCard(
                    product: product,
                    canDelete:
                        widget.session.can(AdminCapability.deleteProducts),
                    onEdit: () => unawaited(_openEditStockPriceDialog(product)),
                    onDelete: () => unawaited(_openDeleteArchiveDialog(product)),
                  ),
                ),
            ],
          ],
        ),
      ),
    );
  }
}

class _CatalogFilterPanel extends StatelessWidget {
  final TextEditingController searchController;
  final TextEditingController categoryController;
  final TextEditingController creatorIdController;
  final bool enabled;
  final bool hasActiveFilters;
  final VoidCallback onApplyFilters;
  final VoidCallback onResetFilters;

  const _CatalogFilterPanel({
    required this.searchController,
    required this.categoryController,
    required this.creatorIdController,
    required this.enabled,
    required this.hasActiveFilters,
    required this.onApplyFilters,
    required this.onResetFilters,
  });

  @override
  Widget build(BuildContext context) {
    return Card(
      elevation: 1,
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          children: [
            _CatalogSearchField(
              controller: searchController,
              enabled: enabled,
              onSubmitted: onApplyFilters,
            ),
            const SizedBox(height: 10),
            Row(
              children: [
                Expanded(
                  child: TextField(
                    controller: categoryController,
                    enabled: enabled,
                    textInputAction: TextInputAction.next,
                    decoration: const InputDecoration(
                      labelText: 'Category',
                      isDense: true,
                      prefixIcon: Icon(Icons.category_outlined, size: 18),
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: TextField(
                    controller: creatorIdController,
                    enabled: enabled,
                    maxLength: 24,
                    textInputAction: TextInputAction.search,
                    onSubmitted: (_) => onApplyFilters(),
                    decoration: const InputDecoration(
                      labelText: 'Creator ID',
                      counterText: '',
                      isDense: true,
                      prefixIcon: Icon(Icons.storefront_outlined, size: 18),
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 10),
            Row(
              mainAxisAlignment: MainAxisAlignment.end,
              children: [
                if (hasActiveFilters)
                  TextButton.icon(
                    onPressed: enabled ? onResetFilters : null,
                    icon: const Icon(Icons.clear, size: 16),
                    label: const Text('Reset'),
                  ),
                const SizedBox(width: 8),
                ElevatedButton.icon(
                  onPressed: enabled ? onApplyFilters : null,
                  icon: const Icon(Icons.filter_list, size: 16),
                  label: const Text('Apply'),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _CatalogSearchField extends StatelessWidget {
  final TextEditingController controller;
  final bool enabled;
  final VoidCallback onSubmitted;

  const _CatalogSearchField({
    required this.controller,
    required this.enabled,
    required this.onSubmitted,
  });

  @override
  Widget build(BuildContext context) {
    return ValueListenableBuilder<TextEditingValue>(
      valueListenable: controller,
      builder: (context, value, _) {
        return TextField(
          controller: controller,
          enabled: enabled,
          textInputAction: TextInputAction.search,
          onSubmitted: (_) => onSubmitted(),
          decoration: InputDecoration(
            labelText: 'Search by name, SKU, or category',
            prefixIcon: const Icon(Icons.search),
            suffixIcon: value.text.isEmpty
                ? null
                : IconButton(
                    onPressed: enabled ? controller.clear : null,
                    icon: const Icon(Icons.close),
                  ),
          ),
        );
      },
    );
  }
}

class _CatalogProductCard extends StatelessWidget {
  final _CatalogProductItem product;
  final bool canDelete;
  final VoidCallback onEdit;
  final VoidCallback onDelete;

  const _CatalogProductCard({
    required this.product,
    required this.canDelete,
    required this.onEdit,
    required this.onDelete,
  });

  @override
  Widget build(BuildContext context) {
    return Card(
      margin: const EdgeInsets.only(bottom: 10),
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            _CatalogProductThumbnail(imageUrl: product.imageUrl),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          product.name,
                          style: const TextStyle(
                            fontSize: 15,
                            fontWeight: FontWeight.bold,
                          ),
                        ),
                      ),
                      IconButton(
                        visualDensity: VisualDensity.compact,
                        icon: const Icon(Icons.edit_outlined, size: 20),
                        tooltip: 'Edit Stock & Price',
                        onPressed: onEdit,
                      ),
                      if (canDelete)
                        IconButton(
                          visualDensity: VisualDensity.compact,
                          icon: const Icon(
                            Icons.delete_outline,
                            size: 20,
                            color: Colors.red,
                          ),
                          tooltip: 'Archive / Delete',
                          onPressed: onDelete,
                        ),
                    ],
                  ),
                  Text(
                    'SKU: ${product.sku.isEmpty ? 'N/A' : product.sku}  •  ${product.category}',
                    style: const TextStyle(fontSize: 12, color: Colors.grey),
                  ),
                  if (product.storeName.isNotEmpty) ...[
                    const SizedBox(height: 2),
                    Text(
                      'Creator: ${product.storeName}',
                      style: const TextStyle(fontSize: 12, color: Colors.grey),
                    ),
                  ],
                  const SizedBox(height: 8),
                  Row(
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: [
                      Text(
                        _DashboardFormatters.formatPaisaAsPkr(
                          product.priceInPaisa,
                        ),
                        style: const TextStyle(
                          fontSize: 14,
                          fontWeight: FontWeight.bold,
                          color: Colors.deepPurple,
                        ),
                      ),
                      _CatalogStockBadge(
                        stock: product.stock,
                        isLowStock: product.isLowStock,
                        isOutOfStock: product.isOutOfStock,
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _CatalogProductThumbnail extends StatelessWidget {
  final String imageUrl;

  const _CatalogProductThumbnail({required this.imageUrl});

  bool get _hasNetworkImage {
    final uri = Uri.tryParse(imageUrl.trim());
    if (uri == null || !uri.hasAuthority || uri.host.isEmpty) return false;
    final scheme = uri.scheme.toLowerCase();
    return kReleaseMode
        ? scheme == 'https'
        : (scheme == 'https' || scheme == 'http');
  }

  @override
  Widget build(BuildContext context) {
    return Container(
      width: 64,
      height: 64,
      decoration: BoxDecoration(
        color: Colors.deepPurple.withValues(alpha: 0.08),
        borderRadius: BorderRadius.circular(8),
      ),
      clipBehavior: Clip.antiAlias,
      child: _hasNetworkImage
          ? Image.network(
              imageUrl,
              fit: BoxFit.cover,
              errorBuilder: (_, __, ___) => const Icon(
                Icons.inventory_2_outlined,
                color: Colors.deepPurple,
              ),
            )
          : const Icon(
              Icons.inventory_2_outlined,
              color: Colors.deepPurple,
            ),
    );
  }
}

class _CatalogStockBadge extends StatelessWidget {
  final int stock;
  final bool isLowStock;
  final bool isOutOfStock;

  const _CatalogStockBadge({
    required this.stock,
    required this.isLowStock,
    required this.isOutOfStock,
  });

  @override
  Widget build(BuildContext context) {
    final Color badgeColor = isOutOfStock
        ? Colors.red
        : (isLowStock ? Colors.orange.shade800 : Colors.green.shade700);
    final String label = isOutOfStock
        ? 'Out of stock'
        : (isLowStock ? 'Low stock: $stock' : 'Stock: $stock');

    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      decoration: BoxDecoration(
        color: badgeColor.withValues(alpha: 0.1),
        borderRadius: BorderRadius.circular(6),
      ),
      child: Text(
        label,
        style: TextStyle(
          fontSize: 11,
          fontWeight: FontWeight.w600,
          color: badgeColor,
        ),
      ),
    );
  }
}

class _EditProductStockPriceDialog extends StatefulWidget {
  final _CatalogProductItem product;
  final String adminToken;
  final String tenantId;
  final SessionRefreshCallback onRefreshSession;
  final Future<void> Function() onSessionInvalidated;

  const _EditProductStockPriceDialog({
    required this.product,
    required this.adminToken,
    this.tenantId = 'default-tenant',
    required this.onRefreshSession,
    required this.onSessionInvalidated,
  });

  @override
  State<_EditProductStockPriceDialog> createState() =>
      _EditProductStockPriceDialogState();
}

class _EditProductStockPriceDialogState
    extends State<_EditProductStockPriceDialog> {
  final _formKey = GlobalKey<FormState>();
  late final TextEditingController _priceController;
  late final TextEditingController _stockController;

  bool _isSubmitting = false;
  String _inlineError = '';

  @override
  void initState() {
    super.initState();
    final rupees = (widget.product.priceInPaisa / 100).toStringAsFixed(2);
    _priceController = TextEditingController(text: rupees);
    _stockController =
        TextEditingController(text: widget.product.stock.toString());
  }

  @override
  void dispose() {
    _priceController.dispose();
    _stockController.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    if (_isSubmitting) return;
    if (!_formKey.currentState!.validate()) return;

    final pricePaisa =
        _ProductValidatorsAndParsers.priceToPaisa(_priceController.text);
    final stock = _ProductValidatorsAndParsers.parseStock(_stockController.text);
    if (pricePaisa == null || stock == null) {
      setState(() => _inlineError = 'Enter valid price and stock values.');
      return;
    }

    setState(() {
      _isSubmitting = true;
      _inlineError = '';
    });

    try {
      final response = await ApiClient.patch(
        '/api/products/${widget.product.id}',
        token: widget.adminToken,
        tenantId: widget.tenantId,
        onRefreshSession: widget.onRefreshSession,
        body: <String, dynamic>{
          'price': pricePaisa,
          'stock': stock,
        },
      );
      if (!mounted) return;
      if (response.statusCode == 401 || response.statusCode == 403) {
        Navigator.of(context).pop(false);
        await widget.onSessionInvalidated();
        return;
      }
      ApiClient.decodeResponse(response);
      ApiClient.ensureSuccess(
        response,
        allowedStatusCodes: const <int>{200},
        fallbackError: 'Could not update product.',
      );
      Navigator.of(context).pop(true);
    } catch (e) {
      if (!mounted) return;
      setState(() => _inlineError = e.toString());
    } finally {
      if (mounted) setState(() => _isSubmitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: Text('Update ${widget.product.name}'),
      content: SingleChildScrollView(
        child: Form(
          key: _formKey,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (_inlineError.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(bottom: 10),
                  child: Text(
                    _inlineError,
                    style: const TextStyle(color: Colors.red, fontSize: 12),
                  ),
                ),
              TextFormField(
                controller: _priceController,
                enabled: !_isSubmitting,
                keyboardType:
                    const TextInputType.numberWithOptions(decimal: true),
                decoration: const InputDecoration(labelText: 'Price (PKR)'),
                validator: _ProductValidatorsAndParsers.validatePrice,
              ),
              const SizedBox(height: 12),
              TextFormField(
                controller: _stockController,
                enabled: !_isSubmitting,
                keyboardType: TextInputType.number,
                decoration: const InputDecoration(labelText: 'Stock Quantity'),
                validator: _ProductValidatorsAndParsers.validateStock,
              ),
            ],
          ),
        ),
      ),
      actions: [
        TextButton(
          onPressed:
              _isSubmitting ? null : () => Navigator.of(context).pop(false),
          child: const Text('Cancel'),
        ),
        ElevatedButton(
          onPressed: _isSubmitting ? null : _save,
          child: _isSubmitting
              ? const SizedBox(
                  width: 18,
                  height: 18,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              : const Text('Save'),
        ),
      ],
    );
  }
}

class _DeleteArchiveProductDialog extends StatefulWidget {
  final _CatalogProductItem product;
  final String adminToken;
  final String tenantId;
  final SessionRefreshCallback onRefreshSession;
  final Future<void> Function() onSessionInvalidated;

  const _DeleteArchiveProductDialog({
    required this.product,
    required this.adminToken,
    this.tenantId = 'default-tenant',
    required this.onRefreshSession,
    required this.onSessionInvalidated,
  });

  @override
  State<_DeleteArchiveProductDialog> createState() =>
      _DeleteArchiveProductDialogState();
}

class _DeleteArchiveProductDialogState
    extends State<_DeleteArchiveProductDialog> {
  bool _archiveOnly = true;
  bool _confirmed = false;
  bool _isSubmitting = false;
  String _inlineError = '';

  Future<void> _confirmAction() async {
    if (_isSubmitting) return;
    if (!_confirmed) {
      setState(() => _inlineError = 'Please confirm before proceeding.');
      return;
    }

    setState(() {
      _isSubmitting = true;
      _inlineError = '';
    });

    try {
      final response = await ApiClient.delete(
        '/api/products/${widget.product.id}',
        token: widget.adminToken,
        tenantId: widget.tenantId,
        onRefreshSession: widget.onRefreshSession,
        body: <String, dynamic>{
          'archive': _archiveOnly,
        },
      );
      if (!mounted) return;
      if (response.statusCode == 401 || response.statusCode == 403) {
        Navigator.of(context).pop(false);
        await widget.onSessionInvalidated();
        return;
      }
      ApiClient.decodeResponse(response);
      ApiClient.ensureSuccess(
        response,
        allowedStatusCodes: const <int>{200, 204},
        fallbackError: 'Could not delete/archive product.',
      );
      Navigator.of(context).pop(true);
    } catch (e) {
      if (!mounted) return;
      setState(() => _inlineError = e.toString());
    } finally {
      if (mounted) setState(() => _isSubmitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: const Text('Archive / Delete Product'),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (_inlineError.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Text(
                _inlineError,
                style: const TextStyle(color: Colors.red, fontSize: 12),
              ),
            ),
          Text('Product: ${widget.product.name}'),
          SwitchListTile(
            contentPadding: EdgeInsets.zero,
            value: _archiveOnly,
            onChanged: _isSubmitting
                ? null
                : (v) => setState(() => _archiveOnly = v),
            title: const Text('Soft-archive instead of hard delete'),
          ),
          CheckboxListTile(
            contentPadding: EdgeInsets.zero,
            controlAffinity: ListTileControlAffinity.leading,
            value: _confirmed,
            onChanged: _isSubmitting
                ? null
                : (v) => setState(() => _confirmed = v ?? false),
            title: const Text('I understand this updates catalog & stats'),
          ),
        ],
      ),
      actions: [
        TextButton(
          onPressed:
              _isSubmitting ? null : () => Navigator.of(context).pop(false),
          child: const Text('Cancel'),
        ),
        ElevatedButton(
          onPressed: _isSubmitting ? null : _confirmAction,
          style: ElevatedButton.styleFrom(
            backgroundColor: Colors.red.shade700,
            foregroundColor: Colors.white,
          ),
          child: const Text('Confirm'),
        ),
      ],
    );
  }
}

class _CatalogLoadingView extends StatelessWidget {
  const _CatalogLoadingView();

  @override
  Widget build(BuildContext context) {
    return const Padding(
      padding: EdgeInsets.all(36),
      child: Center(child: CircularProgressIndicator()),
    );
  }
}

class _CatalogErrorView extends StatelessWidget {
  final String message;
  final VoidCallback onRetry;

  const _CatalogErrorView({
    required this.message,
    required this.onRetry,
  });

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 28),
      child: Column(
        children: [
          const Icon(Icons.error_outline, color: Colors.red, size: 44),
          const SizedBox(height: 10),
          Text(message, textAlign: TextAlign.center),
          const SizedBox(height: 14),
          ElevatedButton.icon(
            onPressed: onRetry,
            icon: const Icon(Icons.refresh),
            label: const Text('Retry'),
          ),
        ],
      ),
    );
  }
}

class _CatalogEmptyView extends StatelessWidget {
  final bool hasActiveFilters;
  final VoidCallback onReset;

  const _CatalogEmptyView({
    required this.hasActiveFilters,
    required this.onReset,
  });

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 32),
      child: Column(
        children: [
          const Icon(Icons.inventory_2_outlined, size: 44, color: Colors.grey),
          const SizedBox(height: 8),
          const Text('No products found.'),
          if (hasActiveFilters) ...[
            const SizedBox(height: 10),
            TextButton(
              onPressed: onReset,
              child: const Text('Clear Filters'),
            ),
          ],
        ],
      ),
    );
  }
}

// ============================================================================
// 9. FEATURE 4, 8 & 9: ORDERS QUEUE, STATUS UPDATE & ORDER CANCELLATION
// ============================================================================

class _AdminOrderSummary {
  final String id;
  final String orderNumber;
  final String status;
  final String paymentMethod;
  final int totalInPaisa;
  final String customerName;

  const _AdminOrderSummary({
    required this.id,
    required this.orderNumber,
    required this.status,
    required this.paymentMethod,
    required this.totalInPaisa,
    required this.customerName,
  });

  factory _AdminOrderSummary.fromJson(Map<String, dynamic> json) {
    final customer = json['customerId'];
    final customerMap =
        customer is Map ? customer : const <dynamic, dynamic>{};
    final rawTotal = json['totalAmount'] ?? json['total'] ?? 0;
    final parsedTotal = rawTotal is int
        ? rawTotal
        : (rawTotal is num && rawTotal.isFinite
            ? rawTotal.toInt()
            : (int.tryParse(rawTotal.toString().trim()) ?? 0));

    return _AdminOrderSummary(
      id: (json['_id'] ?? json['id'] ?? '').toString().trim(),
      orderNumber: (json['orderNumber'] ?? '').toString().trim(),
      status: (json['orderStatus'] ?? json['status'] ?? 'Pending')
          .toString()
          .trim(),
      paymentMethod: (json['paymentMethod'] ?? 'COD').toString().trim(),
      totalInPaisa: parsedTotal,
      customerName:
          (customerMap['name'] ?? customerMap['email'] ?? 'Customer')
              .toString()
              .trim(),
    );
  }
}

class OrdersQueueScreen extends StatefulWidget {
  final AdminSessionData session;
  final SessionRefreshCallback onRefreshSession;
  final Future<void> Function() onSessionInvalidated;
  final Future<void> Function()? onStatsChanged;

  const OrdersQueueScreen({
    super.key,
    required this.session,
    required this.onRefreshSession,
    required this.onSessionInvalidated,
    this.onStatsChanged,
  });

  @override
  State<OrdersQueueScreen> createState() => _OrdersQueueScreenState();
}

class _OrdersQueueScreenState extends State<OrdersQueueScreen> {
  final _searchController = TextEditingController();
  String _statusFilter = 'All';
  List<_AdminOrderSummary> _orders = const <_AdminOrderSummary>[];
  bool _isLoading = true;
  bool _isDisposed = false;
  String _errorMessage = '';

  static const List<String> _filters = <String>[
    'All',
    'Pending',
    'Confirmed',
    'Dispatched',
    'Shipped',
    'Delivered',
    'Cancelled',
  ];

  @override
  void initState() {
    super.initState();
    unawaited(fetchOrders());
  }

  @override
  void dispose() {
    _isDisposed = true;
    _searchController.dispose();
    super.dispose();
  }

  void _showSnack(String msg) {
    if (!_isDisposed && mounted) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
    }
  }

  Future<void> fetchOrders() async {
    if (_isDisposed || !mounted) return;
    setState(() {
      _isLoading = true;
      _errorMessage = '';
    });

    final query = <String, String>{
      if (_statusFilter != 'All') 'status': _statusFilter,
      if (_searchController.text.trim().isNotEmpty)
        'search': _searchController.text.trim(),
    };

    try {
      final response = await ApiClient.get(
        '/api/admin/orders',
        token: widget.session.token,
        tenantId: widget.session.effectiveTenantId,
        queryParameters: query.isEmpty ? null : query,
        onRefreshSession: widget.onRefreshSession,
      );
      if (_isDisposed || !mounted) return;
      if (response.statusCode == 401 || response.statusCode == 403) {
        await widget.onSessionInvalidated();
        return;
      }
      final decoded = ApiClient.decodeResponse(response);
      ApiClient.ensureSuccess(
        response,
        allowedStatusCodes: const <int>{200},
        fallbackError: 'Failed to load orders queue.',
      );
      final rawList = decoded['orders'];
      if (rawList is! List) {
        throw const ApiException('Orders list missing in response.');
      }
      final list = <_AdminOrderSummary>[];
      for (final item in rawList) {
        if (item is Map<String, dynamic>) {
          list.add(_AdminOrderSummary.fromJson(item));
        } else if (item is Map) {
          list.add(
            _AdminOrderSummary.fromJson(
              item.map((k, v) => MapEntry(k.toString(), v)),
            ),
          );
        }
      }
      if (!_isDisposed && mounted) {
        setState(() {
          _orders = list;
          _errorMessage = '';
        });
      }
    } catch (e) {
      if (!_isDisposed && mounted) {
        setState(() => _errorMessage = e.toString());
      }
    } finally {
      if (!_isDisposed && mounted) {
        setState(() => _isLoading = false);
      }
    }
  }

  Future<void> _updateOrder(_AdminOrderSummary? order) async {
    final outcome = await showDialog<_UpdateOrderOutcome>(
      context: context,
      barrierDismissible: false,
      builder: (context) => UpdateOrderStatusDialog(
        adminToken: widget.session.token,
        tenantId: widget.session.effectiveTenantId,
        onRefreshSession: widget.onRefreshSession,
        onSessionInvalidated: widget.onSessionInvalidated,
        initialOrderId: order?.id ?? '',
        initialStage: _OrderWorkflowRules.selectableCurrentStatuses
                .contains(order?.status)
            ? order!.status
            : 'Pending',
      ),
    );
    if (outcome != null && !_isDisposed && mounted) {
      if (outcome.updated) {
        _showSnack('Order updated to ${outcome.newStatus}.');
        await fetchOrders();
        if (!_isDisposed && mounted && widget.onStatsChanged != null) {
          await widget.onStatsChanged!();
        }
      } else if (outcome.errorMessage.isNotEmpty) {
        _showSnack(outcome.errorMessage);
      }
    }
  }

  Future<void> _cancelOrder(_AdminOrderSummary? order) async {
    final outcome = await showDialog<_CancelOrderOutcome>(
      context: context,
      barrierDismissible: false,
      builder: (context) => CancelOrderDialog(
        adminToken: widget.session.token,
        tenantId: widget.session.effectiveTenantId,
        onRefreshSession: widget.onRefreshSession,
        onSessionInvalidated: widget.onSessionInvalidated,
        initialOrderId: order?.id ?? '',
        initialStage: _OrderCancellationRules.knownStages.contains(order?.status)
            ? order!.status
            : 'Pending',
      ),
    );
    if (outcome != null && !_isDisposed && mounted) {
      if (outcome.cancelled) {
        _showSnack('Order cancelled & stock/balance restored.');
        await fetchOrders();
        if (!_isDisposed && mounted && widget.onStatsChanged != null) {
          await widget.onStatsChanged!();
        }
      } else if (outcome.errorMessage.isNotEmpty) {
        _showSnack(outcome.errorMessage);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: const Text('Orders Queue'),
        actions: [
          IconButton(
            onPressed: () => unawaited(_updateOrder(null)),
            icon: const Icon(Icons.edit_note),
            tooltip: 'Update By ID',
          ),
          IconButton(
            onPressed: () => unawaited(_cancelOrder(null)),
            icon: const Icon(Icons.cancel_outlined),
            tooltip: 'Cancel By ID',
          ),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: fetchOrders,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.all(16),
          children: [
            TextField(
              controller: _searchController,
              enabled: !_isLoading,
              onSubmitted: (_) => unawaited(fetchOrders()),
              decoration: InputDecoration(
                labelText: 'Search Order # or Customer',
                prefixIcon: const Icon(Icons.search),
                suffixIcon: IconButton(
                  icon: const Icon(Icons.arrow_forward),
                  onPressed: () => unawaited(fetchOrders()),
                ),
              ),
            ),
            const SizedBox(height: 10),
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: Row(
                children: _filters
                    .map(
                      (status) => Padding(
                        padding: const EdgeInsets.only(right: 6),
                        child: ChoiceChip(
                          label: Text(status),
                          selected: _statusFilter == status,
                          onSelected: _isLoading
                              ? null
                              : (selected) {
                                  if (!selected) return;
                                  setState(() => _statusFilter = status);
                                  unawaited(fetchOrders());
                                },
                        ),
                      ),
                    )
                    .toList(growable: false),
              ),
            ),
            const SizedBox(height: 12),
            if (_isLoading && _orders.isEmpty)
              const Padding(
                padding: EdgeInsets.all(32),
                child: Center(child: CircularProgressIndicator()),
              )
            else if (_errorMessage.isNotEmpty && _orders.isEmpty)
              _CatalogErrorView(
                message: _errorMessage,
                onRetry: () => unawaited(fetchOrders()),
              )
            else if (_orders.isEmpty)
              const Padding(
                padding: EdgeInsets.all(32),
                child: Center(child: Text('No orders match filter.')),
              )
            else
              ..._orders.map(
                (order) => Card(
                  margin: const EdgeInsets.only(bottom: 10),
                  child: ListTile(
                    title: Text(
                      order.orderNumber.isNotEmpty
                          ? 'Order #${order.orderNumber}'
                          : 'Order ${order.id}',
                      style: const TextStyle(fontWeight: FontWeight.bold),
                    ),
                    subtitle: Text(
                      '${order.customerName} • ${order.status} • ${order.paymentMethod}\n${_DashboardFormatters.formatPaisaAsPkr(order.totalInPaisa)}',
                    ),
                    isThreeLine: true,
                    trailing: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        if (_OrderWorkflowRules.selectableCurrentStatuses
                            .contains(order.status))
                          IconButton(
                            icon: const Icon(Icons.local_shipping_outlined),
                            tooltip: 'Advance Status',
                            onPressed: () => unawaited(_updateOrder(order)),
                          ),
                        if (_OrderCancellationRules.canCancelStage(order.status))
                          IconButton(
                            icon: const Icon(
                              Icons.cancel_outlined,
                              color: Colors.red,
                            ),
                            tooltip: 'Cancel Order',
                            onPressed: () => unawaited(_cancelOrder(order)),
                          ),
                      ],
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class _OrderCancellationRules {
  static const List<String> knownStages = <String>[
    'Pending',
    'Confirmed',
    'Dispatched',
    'Shipped',
    'Delivered',
  ];

  static const List<String> cancellableStages = <String>[
    'Pending',
    'Confirmed',
  ];

  static const Set<String> nonCancellableStages = <String>{
    'Dispatched',
    'Shipped',
    'Delivered',
    'Cancelled',
  };

  static bool canCancelStage(String stage) {
    return cancellableStages.contains(stage) &&
        !nonCancellableStages.contains(stage);
  }
}

class _OrderCancellationValidators {
  static final RegExp _orderIdRegex = RegExp(r'^[a-fA-F0-9]{24}$');

  static String? validateOrderId(String? value) {
    final trimmed = value?.trim() ?? '';
    if (trimmed.isEmpty) return 'Order ID is required.';
    if (!_orderIdRegex.hasMatch(trimmed)) {
      return 'Enter a valid 24-character Order ID.';
    }
    return null;
  }

  static String? validateReason(String? value) {
    final trimmed = value?.trim() ?? '';
    if (trimmed.isEmpty) return null;
    if (trimmed.length > 250) {
      return 'Reason cannot exceed 250 characters.';
    }
    return null;
  }
}

class _CancelOrderOutcome {
  final bool cancelled;
  final bool restoredStockAndBalance;
  final String orderNumber;
  final String errorMessage;

  const _CancelOrderOutcome._({
    required this.cancelled,
    this.restoredStockAndBalance = false,
    this.orderNumber = '',
    this.errorMessage = '',
  });

  factory _CancelOrderOutcome.success(Map<String, dynamic> decoded) {
    final order = decoded['order'];
    final orderNumber = order is Map
        ? (order['orderNumber']?.toString().trim() ?? '')
        : '';
    final restoredFlag = decoded['stockRestored'] == true ||
        decoded['balanceRestored'] == true ||
        order is Map;
    return _CancelOrderOutcome._(
      cancelled: true,
      restoredStockAndBalance: restoredFlag,
      orderNumber: orderNumber,
    );
  }

  factory _CancelOrderOutcome.failure(String message) {
    return _CancelOrderOutcome._(cancelled: false, errorMessage: message);
  }
}

class CancelOrderDialog extends StatefulWidget {
  final String adminToken;
  final String tenantId;
  final SessionRefreshCallback onRefreshSession;
  final Future<void> Function() onSessionInvalidated;
  final String initialOrderId;
  final String initialStage;

  const CancelOrderDialog({
    super.key,
    required this.adminToken,
    this.tenantId = 'default-tenant',
    required this.onRefreshSession,
    required this.onSessionInvalidated,
    this.initialOrderId = '',
    this.initialStage = 'Pending',
  });

  @override
  State<CancelOrderDialog> createState() => _CancelOrderDialogState();
}

class _CancelOrderDialogState extends State<CancelOrderDialog> {
  final _formKey = GlobalKey<FormState>();
  late final TextEditingController _orderIdController;
  final _reasonController = TextEditingController();

  late String _currentStage;
  bool _confirmRestore = false;
  bool _isSubmitting = false;
  String _inlineError = '';

  @override
  void initState() {
    super.initState();
    _orderIdController = TextEditingController(text: widget.initialOrderId);
    _currentStage =
        _OrderCancellationRules.knownStages.contains(widget.initialStage)
            ? widget.initialStage
            : 'Pending';
  }

  @override
  void dispose() {
    _orderIdController.dispose();
    _reasonController.dispose();
    super.dispose();
  }

  bool get _stageAllowsCancel =>
      _OrderCancellationRules.canCancelStage(_currentStage);

  Map<String, dynamic> _buildRequestBody() {
    final reason = _reasonController.text.trim();
    return <String, dynamic>{
      'orderStatus': 'Cancelled',
      'restoreInventoryAndBalance': true,
      if (reason.isNotEmpty) 'reason': reason,
    };
  }

  Future<void> _submitCancellation() async {
    if (_isSubmitting) return;
    if (!_formKey.currentState!.validate()) return;

    if (!_stageAllowsCancel) {
      setState(() {
        _inlineError = 'Orders in $_currentStage stage cannot be cancelled.';
      });
      return;
    }

    if (!_confirmRestore) {
      setState(() {
        _inlineError =
            'Please confirm stock & pending creator balance restoration.';
      });
      return;
    }

    final requestToken = widget.adminToken;
    final orderId = _orderIdController.text.trim();

    setState(() {
      _isSubmitting = true;
      _inlineError = '';
    });

    try {
      final response = await ApiClient.patch(
        '/api/orders/$orderId/cancel',
        token: requestToken,
        tenantId: widget.tenantId,
        onRefreshSession: widget.onRefreshSession,
        body: _buildRequestBody(),
      );
      if (!mounted || widget.adminToken != requestToken) return;

      if (response.statusCode == 401 || response.statusCode == 403) {
        Navigator.of(context).pop(
          _CancelOrderOutcome.failure(
            'Session expired or admin access denied.',
          ),
        );
        await widget.onSessionInvalidated();
        return;
      }

      final decoded = ApiClient.decodeResponse(response);
      ApiClient.ensureSuccess(
        response,
        allowedStatusCodes: const <int>{200},
        fallbackError: 'Could not cancel order.',
      );

      Navigator.of(context).pop(_CancelOrderOutcome.success(decoded));
    } catch (error) {
      if (!mounted || widget.adminToken != requestToken) return;
      setState(() => _inlineError = error.toString());
    } finally {
      if (mounted) {
        setState(() => _isSubmitting = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: const Text('Cancel Order & Restore'),
      content: SingleChildScrollView(
        child: _CancelOrderForm(
          formKey: _formKey,
          enabled: !_isSubmitting,
          orderIdController: _orderIdController,
          reasonController: _reasonController,
          currentStage: _currentStage,
          stageAllowsCancel: _stageAllowsCancel,
          confirmRestore: _confirmRestore,
          inlineError: _inlineError,
          onStageChanged: (stage) {
            if (stage == null || _isSubmitting) return;
            setState(() {
              _currentStage = stage;
              _inlineError = '';
            });
          },
          onConfirmRestoreChanged: (value) {
            if (_isSubmitting) return;
            setState(() {
              _confirmRestore = value ?? false;
              _inlineError = '';
            });
          },
          onSubmitted: _submitCancellation,
        ),
      ),
      actions: [
        TextButton(
          onPressed: _isSubmitting ? null : () => Navigator.of(context).pop(),
          child: const Text('Close'),
        ),
        ElevatedButton(
          onPressed: _isSubmitting ? null : _submitCancellation,
          style: ElevatedButton.styleFrom(
            backgroundColor: Colors.red.shade700,
            foregroundColor: Colors.white,
          ),
          child: const Text('Cancel Order'),
        ),
      ],
    );
  }
}

class _CancelOrderForm extends StatelessWidget {
  final GlobalKey<FormState> formKey;
  final bool enabled;
  final TextEditingController orderIdController;
  final TextEditingController reasonController;
  final String currentStage;
  final bool stageAllowsCancel;
  final bool confirmRestore;
  final String inlineError;
  final ValueChanged<String?> onStageChanged;
  final ValueChanged<bool?> onConfirmRestoreChanged;
  final VoidCallback onSubmitted;

  const _CancelOrderForm({
    required this.formKey,
    required this.enabled,
    required this.orderIdController,
    required this.reasonController,
    required this.currentStage,
    required this.stageAllowsCancel,
    required this.confirmRestore,
    required this.inlineError,
    required this.onStageChanged,
    required this.onConfirmRestoreChanged,
    required this.onSubmitted,
  });

  @override
  Widget build(BuildContext context) {
    return Form(
      key: formKey,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (inlineError.isNotEmpty)
            Container(
              margin: const EdgeInsets.only(bottom: 12),
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(
                color: Colors.red.withValues(alpha: 0.08),
                borderRadius: BorderRadius.circular(8),
              ),
              child: Text(
                inlineError,
                style: const TextStyle(color: Colors.red, fontSize: 13),
              ),
            ),
          TextFormField(
            controller: orderIdController,
            enabled: enabled,
            maxLength: 24,
            decoration: const InputDecoration(
              labelText: 'Order ID',
              counterText: '',
              helperText: '24-character MongoDB Order ID.',
            ),
            validator: _OrderCancellationValidators.validateOrderId,
          ),
          const SizedBox(height: 12),
          DropdownButtonFormField<String>(
            value: currentStage,
            items: _OrderCancellationRules.knownStages
                .map(
                  (stage) => DropdownMenuItem<String>(
                    value: stage,
                    child: Text('Stage: $stage'),
                  ),
                )
                .toList(growable: false),
            onChanged: enabled ? onStageChanged : null,
            decoration: const InputDecoration(labelText: 'Order Stage'),
          ),
          const SizedBox(height: 10),
          Container(
            padding: const EdgeInsets.all(10),
            decoration: BoxDecoration(
              color: (stageAllowsCancel ? Colors.orange : Colors.red)
                  .withValues(alpha: 0.08),
              borderRadius: BorderRadius.circular(8),
            ),
            child: Text(
              stageAllowsCancel
                  ? 'Stock and pending creator balance will be restored.'
                  : 'Dispatched, Shipped, or Delivered orders cannot be cancelled.',
              style: const TextStyle(fontSize: 12),
            ),
          ),
          const SizedBox(height: 12),
          TextFormField(
            controller: reasonController,
            enabled: enabled,
            maxLength: 250,
            onFieldSubmitted: (_) => onSubmitted(),
            decoration: const InputDecoration(
              labelText: 'Cancellation Reason (optional)',
            ),
            validator: _OrderCancellationValidators.validateReason,
          ),
          CheckboxListTile(
            contentPadding: EdgeInsets.zero,
            controlAffinity: ListTileControlAffinity.leading,
            enabled: enabled && stageAllowsCancel,
            value: confirmRestore,
            onChanged: onConfirmRestoreChanged,
            title: const Text(
              'Restore Stock & Pending Balance',
              style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600),
            ),
          ),
        ],
      ),
    );
  }
}

class _OrderWorkflowRules {
  static const Map<String, String> nextStatusByCurrent = <String, String>{
    'Pending': 'Confirmed',
    'Confirmed': 'Dispatched',
    'Dispatched': 'Shipped',
    'Shipped': 'Delivered',
  };

  static const List<String> selectableCurrentStatuses = <String>[
    'Pending',
    'Confirmed',
    'Dispatched',
    'Shipped',
  ];

  static String nextStatusFor(String currentStatus) {
    return nextStatusByCurrent[currentStatus] ?? 'Confirmed';
  }

  static bool requiresCodCollection(String targetStatus) {
    return targetStatus == 'Delivered';
  }
}

class _OrderUpdateValidators {
  static final RegExp _orderIdRegex = RegExp(r'^[a-fA-F0-9]{24}$');

  static String? validateOrderId(String? value) {
    final trimmed = value?.trim() ?? '';
    if (trimmed.isEmpty) return 'Order ID is required.';
    if (!_orderIdRegex.hasMatch(trimmed)) {
      return 'Enter a valid 24-character Order ID.';
    }
    return null;
  }

  static String? validateTrackingNumber(String? value) {
    final trimmed = value?.trim() ?? '';
    if (trimmed.isEmpty) return null;
    if (trimmed.length > 100) {
      return 'Tracking number cannot exceed 100 characters.';
    }
    return null;
  }
}

class _UpdateOrderOutcome {
  final bool updated;
  final String orderNumber;
  final String newStatus;
  final String errorMessage;

  const _UpdateOrderOutcome._({
    required this.updated,
    this.orderNumber = '',
    this.newStatus = '',
    this.errorMessage = '',
  });

  factory _UpdateOrderOutcome.success(
    Map<String, dynamic> decoded,
    String fallbackStatus,
  ) {
    final order = decoded['order'];
    final orderNumber = order is Map
        ? (order['orderNumber']?.toString().trim() ?? '')
        : '';
    final status = order is Map
        ? (order['orderStatus']?.toString().trim() ?? fallbackStatus)
        : fallbackStatus;
    return _UpdateOrderOutcome._(
      updated: true,
      orderNumber: orderNumber,
      newStatus: status.isEmpty ? fallbackStatus : status,
    );
  }

  factory _UpdateOrderOutcome.failure(String message) {
    return _UpdateOrderOutcome._(updated: false, errorMessage: message);
  }
}

class UpdateOrderStatusDialog extends StatefulWidget {
  final String adminToken;
  final String tenantId;
  final SessionRefreshCallback onRefreshSession;
  final Future<void> Function() onSessionInvalidated;
  final String initialOrderId;
  final String initialStage;

  const UpdateOrderStatusDialog({
    super.key,
    required this.adminToken,
    this.tenantId = 'default-tenant',
    required this.onRefreshSession,
    required this.onSessionInvalidated,
    this.initialOrderId = '',
    this.initialStage = 'Pending',
  });

  @override
  State<UpdateOrderStatusDialog> createState() => _UpdateOrderStatusDialogState();
}

class _UpdateOrderStatusDialogState extends State<UpdateOrderStatusDialog> {
  final _formKey = GlobalKey<FormState>();
  late final TextEditingController _orderIdController;
  final _trackingController = TextEditingController();

  late String _currentStage;
  bool _codCollected = false;
  bool _isSubmitting = false;
  String _inlineError = '';

  @override
  void initState() {
    super.initState();
    _orderIdController = TextEditingController(text: widget.initialOrderId);
    _currentStage = _OrderWorkflowRules.selectableCurrentStatuses
            .contains(widget.initialStage)
        ? widget.initialStage
        : 'Pending';
  }

  @override
  void dispose() {
    _orderIdController.dispose();
    _trackingController.dispose();
    super.dispose();
  }

  String get _targetStatus => _OrderWorkflowRules.nextStatusFor(_currentStage);
  bool get _needsCodToggle =>
      _OrderWorkflowRules.requiresCodCollection(_targetStatus);

  void _onCurrentStageChanged(String? nextStage) {
    if (nextStage == null || _isSubmitting) return;
    final nextTarget = _OrderWorkflowRules.nextStatusFor(nextStage);
    setState(() {
      _currentStage = nextStage;
      if (!_OrderWorkflowRules.requiresCodCollection(nextTarget)) {
        _codCollected = false;
      }
      _inlineError = '';
    });
  }

  Map<String, dynamic> _buildRequestBody() {
    final cleanTracking = _trackingController.text.trim();
    final target = _targetStatus;
    return <String, dynamic>{
      'orderStatus': target,
      if (_needsCodToggle) 'codCollected': _codCollected,
      if (cleanTracking.isNotEmpty) 'trackingNumber': cleanTracking,
    };
  }

  Future<void> _submitOrderUpdate() async {
    if (_isSubmitting) return;
    if (!_formKey.currentState!.validate()) return;

    final target = _targetStatus;
    if (_needsCodToggle && !_codCollected) {
      setState(() {
        _inlineError =
            'Confirm COD cash collection before marking order Delivered.';
      });
      return;
    }

    final requestToken = widget.adminToken;
    final orderId = _orderIdController.text.trim();

    setState(() {
      _isSubmitting = true;
      _inlineError = '';
    });

    try {
      final response = await ApiClient.patch(
        '/api/admin/orders/$orderId/status',
        token: requestToken,
        tenantId: widget.tenantId,
        onRefreshSession: widget.onRefreshSession,
        body: _buildRequestBody(),
      );
      if (!mounted || widget.adminToken != requestToken) return;

      if (response.statusCode == 401 || response.statusCode == 403) {
        Navigator.of(context).pop(
          _UpdateOrderOutcome.failure('Session expired or admin access denied.'),
        );
        await widget.onSessionInvalidated();
        return;
      }

      final decoded = ApiClient.decodeResponse(response);
      ApiClient.ensureSuccess(
        response,
        allowedStatusCodes: const <int>{200},
        fallbackError: 'Could not update order status.',
      );

      Navigator.of(context).pop(_UpdateOrderOutcome.success(decoded, target));
    } catch (error) {
      if (!mounted || widget.adminToken != requestToken) return;
      setState(() => _inlineError = error.toString());
    } finally {
      if (mounted) setState(() => _isSubmitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: const Text('Update Order Status'),
      content: SingleChildScrollView(
        child: Form(
          key: _formKey,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (_inlineError.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(bottom: 10),
                  child: Text(
                    _inlineError,
                    style: const TextStyle(color: Colors.red, fontSize: 12),
                  ),
                ),
              TextFormField(
                controller: _orderIdController,
                enabled: !_isSubmitting,
                maxLength: 24,
                decoration: const InputDecoration(
                  labelText: 'Order ID',
                  counterText: '',
                ),
                validator: _OrderUpdateValidators.validateOrderId,
              ),
              const SizedBox(height: 12),
              DropdownButtonFormField<String>(
                value: _currentStage,
                items: _OrderWorkflowRules.selectableCurrentStatuses
                    .map(
                      (stage) => DropdownMenuItem<String>(
                        value: stage,
                        child: Text('Current: $stage'),
                      ),
                    )
                    .toList(growable: false),
                onChanged: _isSubmitting ? null : _onCurrentStageChanged,
                decoration: const InputDecoration(labelText: 'Current Stage'),
              ),
              const SizedBox(height: 10),
              Text(
                'Next Status: $_currentStage -> $_targetStatus',
                style: const TextStyle(
                  fontWeight: FontWeight.w600,
                  color: Colors.deepPurple,
                ),
              ),
              const SizedBox(height: 12),
              TextFormField(
                controller: _trackingController,
                enabled: !_isSubmitting,
                maxLength: 100,
                onFieldSubmitted: _needsCodToggle
                    ? null
                    : (_) => unawaited(_submitOrderUpdate()),
                decoration: const InputDecoration(
                  labelText: 'Tracking Number (optional)',
                ),
                validator: _OrderUpdateValidators.validateTrackingNumber,
              ),
              if (_needsCodToggle)
                CheckboxListTile(
                  contentPadding: EdgeInsets.zero,
                  controlAffinity: ListTileControlAffinity.leading,
                  enabled: !_isSubmitting,
                  value: _codCollected,
                  onChanged: (v) => setState(() => _codCollected = v ?? false),
                  title: const Text('COD Cash Collected'),
                ),
            ],
          ),
        ),
      ),
      actions: [
        TextButton(
          onPressed: _isSubmitting ? null : () => Navigator.of(context).pop(),
          child: const Text('Cancel'),
        ),
        ElevatedButton(
          onPressed:
              _isSubmitting ? null : () => unawaited(_submitOrderUpdate()),
          child: const Text('Update'),
        ),
      ],
    );
  }
}

// ============================================================================
// 10. FEATURE 2 & 3: CREATOR VERIFY, STATUS TOGGLE & PAYOUT SETTLEMENT
// ============================================================================

class _CreatorManagementOutcome {
  final bool succeeded;
  final String summaryMessage;
  final String errorMessage;

  const _CreatorManagementOutcome._({
    required this.succeeded,
    this.summaryMessage = '',
    this.errorMessage = '',
  });

  factory _CreatorManagementOutcome.success(String message) =>
      _CreatorManagementOutcome._(succeeded: true, summaryMessage: message);

  factory _CreatorManagementOutcome.failure(String error) =>
      _CreatorManagementOutcome._(succeeded: false, errorMessage: error);
}

class CreatorManagementDialog extends StatefulWidget {
  final AdminSessionData session;
  final int initialTabIndex;
  final SessionRefreshCallback onRefreshSession;
  final Future<void> Function() onSessionInvalidated;

  const CreatorManagementDialog({
    super.key,
    required this.session,
    this.initialTabIndex = 0,
    required this.onRefreshSession,
    required this.onSessionInvalidated,
  });

  @override
  State<CreatorManagementDialog> createState() =>
      _CreatorManagementDialogState();
}

class _CreatorManagementDialogState extends State<CreatorManagementDialog>
    with SingleTickerProviderStateMixin {
  static final RegExp _idRegex = RegExp(r'^[a-fA-F0-9]{24}$');

  late final TabController _tabController;
  final _formKey = GlobalKey<FormState>();
  final _creatorIdController = TextEditingController();
  final _noteController = TextEditingController();

  bool _targetActive = false;
  bool _confirmed = false;
  bool _isSubmitting = false;
  String _inlineError = '';

  @override
  void initState() {
    super.initState();
    _tabController = TabController(
      length: 3,
      vsync: this,
      initialIndex: widget.initialTabIndex.clamp(0, 2),
    )..addListener(() {
        if (!_tabController.indexIsChanging) {
          setState(() => _inlineError = '');
        }
      });
  }

  @override
  void dispose() {
    _tabController.dispose();
    _creatorIdController.dispose();
    _noteController.dispose();
    super.dispose();
  }

  String? _validateId(String? value) {
    final trimmed = value?.trim() ?? '';
    if (trimmed.isEmpty) return 'Creator ID is required.';
    if (!_idRegex.hasMatch(trimmed)) {
      return 'Enter a valid 24-character Creator ID.';
    }
    return null;
  }

  Future<void> _executeCurrentAction() async {
    if (_isSubmitting) return;
    if (!_formKey.currentState!.validate()) return;

    final tab = _tabController.index;
    final requiredCap = tab == 0
        ? AdminCapability.verifyCreator
        : (tab == 1
            ? AdminCapability.toggleCreatorStatus
            : AdminCapability.settleCreatorPayout);

    if (!widget.session.can(requiredCap)) {
      setState(() => _inlineError = AdminRoleGuard.denialMessage(requiredCap));
      return;
    }

    if (!_confirmed) {
      setState(() => _inlineError = 'Please confirm this creator action.');
      return;
    }

    final creatorId = _creatorIdController.text.trim();
    final note = _noteController.text.trim();

    setState(() {
      _isSubmitting = true;
      _inlineError = '';
    });

    try {
      late final http.Response response;
      late final String successText;

      if (tab == 0) {
        response = await ApiClient.patch(
          '/api/admin/creators/$creatorId/verify',
          token: widget.session.token,
          tenantId: widget.session.effectiveTenantId,
          onRefreshSession: widget.onRefreshSession,
          body: <String, dynamic>{
            if (note.isNotEmpty) 'note': note,
          },
        );
        successText = 'Creator verified successfully.';
      } else if (tab == 1) {
        response = await ApiClient.patch(
          '/api/admin/creators/$creatorId/status',
          token: widget.session.token,
          tenantId: widget.session.effectiveTenantId,
          onRefreshSession: widget.onRefreshSession,
          body: <String, dynamic>{
            'isActive': _targetActive,
            if (note.isNotEmpty) 'reason': note,
          },
        );
        successText = _targetActive
            ? 'Creator account activated.'
            : 'Creator account suspended.';
      } else {
        response = await ApiClient.patch(
          '/api/admin/creators/$creatorId/settle-payout',
          token: widget.session.token,
          tenantId: widget.session.effectiveTenantId,
          onRefreshSession: widget.onRefreshSession,
          body: <String, dynamic>{
            'settleAllPending': true,
            if (note.isNotEmpty) 'reference': note,
          },
        );
        successText = 'Creator payout settled.';
      }

      if (!mounted) return;
      if (response.statusCode == 401 || response.statusCode == 403) {
        Navigator.of(context).pop(
          _CreatorManagementOutcome.failure('Session expired or denied.'),
        );
        await widget.onSessionInvalidated();
        return;
      }

      ApiClient.decodeResponse(response);
      ApiClient.ensureSuccess(
        response,
        allowedStatusCodes: const <int>{200},
        fallbackError: 'Creator operation failed.',
      );

      Navigator.of(context).pop(_CreatorManagementOutcome.success(successText));
    } catch (e) {
      if (!mounted) return;
      setState(() => _inlineError = e.toString());
    } finally {
      if (mounted) setState(() => _isSubmitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final tab = _tabController.index;

    return AlertDialog(
      title: const Text('Creator Controls'),
      content: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            TabBar(
              controller: _tabController,
              tabs: const [
                Tab(text: 'Verify'),
                Tab(text: 'Status'),
                Tab(text: 'Payout'),
              ],
            ),
            const SizedBox(height: 12),
            if (_inlineError.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(bottom: 10),
                child: Text(
                  _inlineError,
                  style: const TextStyle(color: Colors.red, fontSize: 12),
                ),
              ),
            Form(
              key: _formKey,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  TextFormField(
                    controller: _creatorIdController,
                    enabled: !_isSubmitting,
                    maxLength: 24,
                    decoration: const InputDecoration(
                      labelText: 'Creator ID',
                      counterText: '',
                    ),
                    validator: _validateId,
                  ),
                  if (tab == 1) ...[
                    const SizedBox(height: 10),
                    SwitchListTile(
                      contentPadding: EdgeInsets.zero,
                      value: _targetActive,
                      onChanged: _isSubmitting
                          ? null
                          : (v) => setState(() => _targetActive = v),
                      title: Text(
                        _targetActive ? 'Set Active' : 'Suspend / Inactive',
                      ),
                    ),
                  ],
                  const SizedBox(height: 10),
                  TextFormField(
                    controller: _noteController,
                    enabled: !_isSubmitting,
                    maxLength: 150,
                    decoration: InputDecoration(
                      labelText: tab == 2
                          ? 'Payout Reference (optional)'
                          : 'Note / Reason (optional)',
                    ),
                  ),
                  CheckboxListTile(
                    contentPadding: EdgeInsets.zero,
                    controlAffinity: ListTileControlAffinity.leading,
                    value: _confirmed,
                    onChanged: _isSubmitting
                        ? null
                        : (v) => setState(() => _confirmed = v ?? false),
                    title: Text(
                      tab == 0
                          ? 'Confirm creator verification'
                          : (tab == 1
                              ? 'Confirm creator status change'
                              : 'Confirm full pending payout settlement'),
                      style: const TextStyle(fontSize: 12),
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: _isSubmitting ? null : () => Navigator.of(context).pop(),
          child: const Text('Cancel'),
        ),
        ElevatedButton(
          onPressed:
              _isSubmitting ? null : () => unawaited(_executeCurrentAction()),
          child: Text(
            tab == 0 ? 'Verify' : (tab == 1 ? 'Apply Status' : 'Settle Payout'),
          ),
        ),
      ],
    );
  }
}

// ============================================================================
// 11. FEATURE 5, 6 & 7: AUDIT LOGS, CUSTOMERS & PLATFORM SETTINGS
// ============================================================================

class AuditLogsScreen extends StatefulWidget {
  final AdminSessionData session;
  final SessionRefreshCallback onRefreshSession;
  final Future<void> Function() onSessionInvalidated;

  const AuditLogsScreen({
    super.key,
    required this.session,
    required this.onRefreshSession,
    required this.onSessionInvalidated,
  });

  @override
  State<AuditLogsScreen> createState() => _AuditLogsScreenState();
}

class _AuditLogsScreenState extends State<AuditLogsScreen> {
  final _actionController = TextEditingController();
  List> _logs = const >[];
  bool _isLoading = true;
  String _error = '';

  @override
  void initState() {
    super.initState();
    unawaited(_fetchLogs());
  }

  @override
  void dispose() {
    _actionController.dispose();
    super.dispose();
  }

  Future<void> _fetchLogs() async {
    if (!mounted) return;
    setState(() {
      _isLoading = true;
      _error = '';
    });
    try {
      final res = await ApiClient.get(
        '/api/admin/audit-logs',
        token: widget.session.token,
        tenantId: widget.session.effectiveTenantId,
        onRefreshSession: widget.onRefreshSession,
        queryParameters: _actionController.text.trim().isEmpty
            ? null
            : <String, String>{'action': _actionController.text.trim()},
      );
      if (!mounted) return;
      if (res.statusCode == 401 || res.statusCode == 403) {
        await widget.onSessionInvalidated();
        return;
      }
      final decoded = ApiClient.decodeResponse(res);
      ApiClient.ensureSuccess(
        res,
        allowedStatusCodes: const <int>{200},
        fallbackError: 'Failed to load audit logs.',
      );
      final raw = decoded['logs'];
      final items = >[];
      if (raw is List) {
        for (final entry in raw) {
          if (entry is Map) {
            items.add(entry.map((k, v) => MapEntry(k.toString(), v)));
          }
        }
      }
      if (mounted) setState(() => _logs = items);
    } catch (e) {
      if (mounted) setState(() => _error = e.toString());
    } finally {
      if (mounted) setState(() => _isLoading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Audit Logs')),
      body: RefreshIndicator(
        onRefresh: _fetchLogs,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.all(16),
          children: [
            TextField(
              controller: _actionController,
              onSubmitted: (_) => unawaited(_fetchLogs()),
              decoration: InputDecoration(
                labelText: 'Filter by Action (e.g. VERIFY_CREATOR)',
                suffixIcon: IconButton(
                  icon: const Icon(Icons.search),
                  onPressed: () => unawaited(_fetchLogs()),
                ),
              ),
            ),
            const SizedBox(height: 12),
            if (_isLoading && _logs.isEmpty)
              const Center(child: CircularProgressIndicator())
            else if (_error.isNotEmpty && _logs.isEmpty)
              Text(_error, style: const TextStyle(color: Colors.red))
            else if (_logs.isEmpty)
              const Center(child: Text('No audit logs found.'))
            else
              ..._logs.map(
                (log) => Card(
                  margin: const EdgeInsets.only(bottom: 8),
                  child: ListTile(
                    leading: const Icon(Icons.verified_user_outlined),
                    title: Text((log['action'] ?? 'ACTION').toString()),
                    subtitle: Text(
                      'Actor: ${(log['actorRole'] ?? log['actor'] ?? 'Admin')} • Target: ${(log['targetId'] ?? '-')}\nTime: ${_DashboardFormatters.formatServerTime(log['createdAt'])}',
                    ),
                    isThreeLine: true,
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class _CustomerStatusHelper {
  static const List<String> selectableStatuses = <String>[
    'Active',
    'Suspended',
    'Banned',
  ];

  static String normalizeAccountStatus(Map<String, dynamic> customer) {
    final rawStatus = customer['accountStatus']?.toString().trim() ?? '';
    if (rawStatus.isNotEmpty) {
      final lower = rawStatus.toLowerCase();
      if (lower == 'active') return 'Active';
      if (lower == 'suspended') return 'Suspended';
      if (lower == 'banned') return 'Banned';
      return rawStatus;
    }

    if (customer['isDeleted'] == true) {
      return 'Deleted';
    }
    if (customer['isBlocked'] == true) {
      return 'Suspended';
    }
    final legacyStatus = customer['status']?.toString().trim().toLowerCase() ?? '';
    if (legacyStatus == 'blocked' || legacyStatus == 'suspended') {
      return 'Suspended';
    }
    if (legacyStatus == 'banned') {
      return 'Banned';
    }
    return 'Active';
  }

  static bool isCustomerActive(Map<String, dynamic> customer) {
    if (customer['isDeleted'] == true) return false;
    if (customer['isBlocked'] == true) return false;
    final status = normalizeAccountStatus(customer).toLowerCase();
    return status == 'active';
  }
}

class CustomersDirectoryScreen extends StatefulWidget {
  final AdminSessionData session;
  final SessionRefreshCallback onRefreshSession;
  final Future<void> Function() onSessionInvalidated;
  final Future<void> Function()? onStatsChanged;

  const CustomersDirectoryScreen({
    super.key,
    required this.session,
    required this.onRefreshSession,
    required this.onSessionInvalidated,
    this.onStatsChanged,
  });

  @override
  State<CustomersDirectoryScreen> createState() =>
      _CustomersDirectoryScreenState();
}

class _CustomersDirectoryScreenState extends State<CustomersDirectoryScreen> {
  List> _customers = const >[];
  bool _isLoading = true;
  String _error = '';

  @override
  void initState() {
    super.initState();
    unawaited(_fetchCustomers());
  }

  Future<void> _fetchCustomers() async {
    if (!mounted) return;
    setState(() {
      _isLoading = true;
      _error = '';
    });
    try {
      final res = await ApiClient.get(
        '/api/admin/customers',
        token: widget.session.token,
        tenantId: widget.session.effectiveTenantId,
        onRefreshSession: widget.onRefreshSession,
      );
      if (!mounted) return;
      if (res.statusCode == 401 || res.statusCode == 403) {
        await widget.onSessionInvalidated();
        return;
      }
      final decoded = ApiClient.decodeResponse(res);
      ApiClient.ensureSuccess(
        res,
        allowedStatusCodes: const <int>{200},
        fallbackError: 'Failed to load customers.',
      );
      final raw = decoded['customers'];
      final list = >[];
      if (raw is List) {
        for (final c in raw) {
          if (c is Map) {
            list.add(c.map((k, v) => MapEntry(k.toString(), v)));
          }
        }
      }
      if (mounted) setState(() => _customers = list);
    } catch (e) {
      if (mounted) setState(() => _error = e.toString());
    } finally {
      if (mounted) setState(() => _isLoading = false);
    }
  }

  Future<void> _updateCustomerAccountStatus(
    Map<String, dynamic> customer,
    String nextAccountStatus,
  ) async {
    if (!widget.session.can(AdminCapability.updateCustomerStatus)) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            AdminRoleGuard.denialMessage(AdminCapability.updateCustomerStatus),
          ),
        ),
      );
      return;
    }
    final id = (customer['_id'] ?? customer['id'] ?? '').toString().trim();
    if (id.isEmpty) return;

    final isBlocked = nextAccountStatus != 'Active';

    try {
      final res = await ApiClient.patch(
        '/api/admin/customers/$id/status',
        token: widget.session.token,
        tenantId: widget.session.effectiveTenantId,
        onRefreshSession: widget.onRefreshSession,
        body: <String, dynamic>{
          'accountStatus': nextAccountStatus,
          'isBlocked': isBlocked,
        },
      );
      if (!mounted) return;
      if (res.statusCode == 401 || res.statusCode == 403) {
        await widget.onSessionInvalidated();
        return;
      }
      ApiClient.decodeResponse(res);
      ApiClient.ensureSuccess(
        res,
        allowedStatusCodes: const <int>{200},
        fallbackError: 'Failed to update customer status.',
      );
      await _fetchCustomers();
      if (!mounted) return;
      if (widget.onStatsChanged != null) await widget.onStatsChanged!();
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(e.toString())));
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Customers Directory')),
      body: RefreshIndicator(
        onRefresh: _fetchCustomers,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.all(16),
          children: [
            if (_isLoading && _customers.isEmpty)
              const Center(child: CircularProgressIndicator())
            else if (_error.isNotEmpty && _customers.isEmpty)
              Text(_error, style: const TextStyle(color: Colors.red))
            else if (_customers.isEmpty)
              const Center(child: Text('No customers found.'))
            else
              ..._customers.map((customer) {
                final isDeleted = customer['isDeleted'] == true;
                final currentStatus =
                    _CustomerStatusHelper.normalizeAccountStatus(customer);
                final isActive = _CustomerStatusHelper.isCustomerActive(customer);
                final dropdownValue =
                    _CustomerStatusHelper.selectableStatuses.contains(currentStatus)
                        ? currentStatus
                        : 'Active';

                return Card(
                  margin: const EdgeInsets.only(bottom: 8),
                  child: ListTile(
                    title: Text((customer['name'] ?? 'Customer').toString()),
                    subtitle: Text(
                      '${customer['email'] ?? ''} • $currentStatus${isDeleted ? ' (Archived)' : ''}',
                    ),
                    trailing: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        DropdownButton<String>(
                          value: dropdownValue,
                          underline: const SizedBox.shrink(),
                          items: _CustomerStatusHelper.selectableStatuses
                              .map(
                                (status) => DropdownMenuItem<String>(
                                  value: status,
                                  child: Text(
                                    status,
                                    style: const TextStyle(fontSize: 12),
                                  ),
                                ),
                              )
                              .toList(growable: false),
                          onChanged: isDeleted
                              ? null
                              : (selected) {
                                  if (selected == null ||
                                      selected == dropdownValue) {
                                    return;
                                  }
                                  unawaited(
                                    _updateCustomerAccountStatus(
                                      customer,
                                      selected,
                                    ),
                                  );
                                },
                        ),
                        Switch(
                          value: isActive,
                          onChanged: isDeleted
                              ? null
                              : (active) => unawaited(
                                    _updateCustomerAccountStatus(
                                      customer,
                                      active ? 'Active' : 'Suspended',
                                    ),
                                  ),
                        ),
                      ],
                    ),
                  ),
                );
              }),
          ],
        ),
      ),
    );
  }
}

class PlatformSettingsScreen extends StatefulWidget {
  final AdminSessionData session;
  final SessionRefreshCallback onRefreshSession;
  final Future<void> Function() onSessionInvalidated;
  final Future<void> Function()? onStatsChanged;

  const PlatformSettingsScreen({
    super.key,
    required this.session,
    required this.onRefreshSession,
    required this.onSessionInvalidated,
    this.onStatsChanged,
  });

  @override
  State<PlatformSettingsScreen> createState() => _PlatformSettingsScreenState();
}

class _PlatformSettingsScreenState extends State<PlatformSettingsScreen> {
  final _formKey = GlobalKey<FormState>();
  final _commissionBpsController = TextEditingController(text: '1000');
  final _deliveryPaisaController = TextEditingController(text: '25000');
  bool _isLoading = true;
  bool _isSaving = false;
  String _error = '';

  @override
  void initState() {
    super.initState();
    unawaited(_loadSettings());
  }

  @override
  void dispose() {
    _commissionBpsController.dispose();
    _deliveryPaisaController.dispose();
    super.dispose();
  }

  Future<void> _loadSettings() async {
    setState(() {
      _isLoading = true;
      _error = '';
    });
    try {
      final res = await ApiClient.get(
        '/api/admin/settings',
        token: widget.session.token,
        tenantId: widget.session.effectiveTenantId,
        onRefreshSession: widget.onRefreshSession,
      );
      if (!mounted) return;
      if (res.statusCode == 401 || res.statusCode == 403) {
        await widget.onSessionInvalidated();
        return;
      }
      final decoded = ApiClient.decodeResponse(res);
      ApiClient.ensureSuccess(
        res,
        allowedStatusCodes: const <int>{200},
        fallbackError: 'Failed to load platform settings.',
      );
      final settings =
          decoded['settings'] is Map ? decoded['settings'] as Map : decoded;
      if (!mounted) return;
      if (settings['commissionBps'] != null) {
        _commissionBpsController.text = settings['commissionBps'].toString();
      }
      if (settings['defaultDeliveryPaisa'] != null) {
        _deliveryPaisaController.text =
            settings['defaultDeliveryPaisa'].toString();
      }
    } catch (e) {
      if (mounted) setState(() => _error = e.toString());
    } finally {
      if (mounted) setState(() => _isLoading = false);
    }
  }

  Future<void> _saveSettings() async {
    if (_isSaving || !_formKey.currentState!.validate()) return;
    final commissionBps = int.tryParse(_commissionBpsController.text.trim());
    final deliveryPaisa = int.tryParse(_deliveryPaisaController.text.trim());
    if (commissionBps == null ||
        commissionBps < 0 ||
        commissionBps > 10000 ||
        deliveryPaisa == null ||
        deliveryPaisa < 0) {
      setState(() =>
          _error = 'Enter valid commission (0-10000 bps) and delivery paisa.');
      return;
    }

    setState(() {
      _isSaving = true;
      _error = '';
    });
    try {
      final res = await ApiClient.patch(
        '/api/admin/settings',
        token: widget.session.token,
        tenantId: widget.session.effectiveTenantId,
        onRefreshSession: widget.onRefreshSession,
        body: <String, dynamic>{
          'commissionBps': commissionBps,
          'defaultDeliveryPaisa': deliveryPaisa,
        },
      );
      if (!mounted) return;
      if (res.statusCode == 401 || res.statusCode == 403) {
        await widget.onSessionInvalidated();
        return;
      }
      ApiClient.decodeResponse(res);
      ApiClient.ensureSuccess(
        res,
        allowedStatusCodes: const <int>{200},
        fallbackError: 'Failed to save platform settings.',
      );
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Platform settings updated.')),
      );
      if (widget.onStatsChanged != null) await widget.onStatsChanged!();
    } catch (e) {
      if (mounted) setState(() => _error = e.toString());
    } finally {
      if (mounted) setState(() => _isSaving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Platform Settings')),
      body: _isLoading
          ? const Center(child: CircularProgressIndicator())
          : Padding(
              padding: const EdgeInsets.all(16),
              child: Form(
                key: _formKey,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    if (_error.isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 12),
                        child: Text(
                          _error,
                          style: const TextStyle(color: Colors.red),
                        ),
                      ),
                    TextFormField(
                      controller: _commissionBpsController,
                      enabled: !_isSaving,
                      keyboardType: TextInputType.number,
                      decoration: const InputDecoration(
                        labelText: 'Platform Commission (Basis Points, 0-10000)',
                        helperText: '1000 bps = 10.00%',
                      ),
                    ),
                    const SizedBox(height: 14),
                    TextFormField(
                      controller: _deliveryPaisaController,
                      enabled: !_isSaving,
                      keyboardType: TextInputType.number,
                      decoration: const InputDecoration(
                        labelText: 'Default Delivery Fee (Paisa)',
                        helperText: '25000 paisa = Rs. 250.00',
                      ),
                    ),
                    const SizedBox(height: 20),
                    ElevatedButton(
                      onPressed:
                          _isSaving ? null : () => unawaited(_saveSettings()),
                      child: const Text('Save Settings'),
                    ),
                  ],
                ),
              ),
            ),
    );
  }
}

// ============================================================================
// 12. ADD PRODUCT DIALOG & SHARED STAT CARD WIDGET (Further Sub-Parts)
// ============================================================================

class _ProductValidatorsAndParsers {
  static const int maxSafeInteger = 9007199254740991;
  static final RegExp _creatorIdRegex = RegExp(r'^[a-fA-F0-9]{24}$');
  static final RegExp _skuRegex = RegExp(r'^[A-Za-z0-9_-]{2,50}$');
  static final RegExp _priceRegex = RegExp(r'^\d{1,12}(\.\d{1,2})?$');

  static String? validateCreatorId(String? value) {
    final trimmed = value?.trim() ?? '';
    if (trimmed.isEmpty) return 'Creator ID is required.';
    if (!_creatorIdRegex.hasMatch(trimmed)) {
      return 'Enter a valid 24-character Creator ID.';
    }
    return null;
  }

  static String? validateName(String? value) {
    final trimmed = value?.trim() ?? '';
    if (trimmed.length < 2) return 'Enter at least 2 characters.';
    if (trimmed.length > 100) return 'Maximum 100 characters allowed.';
    return null;
  }

  static String? validateSku(String? value) {
    final trimmed = value?.trim() ?? '';
    if (!_skuRegex.hasMatch(trimmed)) {
      return 'Use letters, numbers, - or _.';
    }
    return null;
  }

  static String? validateCategory(String? value) {
    final trimmed = value?.trim() ?? '';
    if (trimmed.isEmpty) return 'Category is required.';
    if (trimmed.length > 80) return 'Maximum 80 characters allowed.';
    return null;
  }

  static bool isValidUrl(String value) {
    final uri = Uri.tryParse(value);
    if (uri == null || !uri.hasAuthority || uri.host.isEmpty) return false;
    final scheme = uri.scheme.toLowerCase();
    if (kReleaseMode) return scheme == 'https';
    return scheme == 'https' || scheme == 'http';
  }

  static String? validateImageUrl(String? value) {
    final trimmed = value?.trim() ?? '';
    if (trimmed.isEmpty) return null;
    if (trimmed.length > 2048) return 'Image URL is too long.';
    if (!isValidUrl(trimmed)) {
      return kReleaseMode
          ? 'Enter a valid HTTPS URL.'
          : 'Enter a valid HTTP or HTTPS URL.';
    }
    return null;
  }

  static int? priceToPaisa(String value) {
    final input = value.trim();
    if (!_priceRegex.hasMatch(input)) return null;
    final parts = input.split('.');
    final rupees = int.tryParse(parts[0]);
    if (rupees == null) return null;
    final paisaText = parts.length == 2 ? parts[1].padRight(2, '0') : '00';
    final paisa = int.tryParse(paisaText);
    if (paisa == null) return null;
    if (rupees > maxSafeInteger ~/ 100) return null;
    final total = rupees * 100 + paisa;
    if (total > maxSafeInteger) return null;
    return total;
  }

  static String? validatePrice(String? value) {
    final trimmed = value?.trim() ?? '';
    if (trimmed.isEmpty) return 'Price is required.';
    if (priceToPaisa(trimmed) == null) {
      return 'Enter a valid price with up to 2 decimals.';
    }
    return null;
  }

  static int? parseStock(String? value) {
    final trimmed = value?.trim() ?? '';
    if (trimmed.isEmpty) return null;
    final parsed = int.tryParse(trimmed);
    if (parsed == null || parsed < 0 || parsed > maxSafeInteger) {
      return null;
    }
    return parsed;
  }

  static String? validateStock(String? value) {
    if (parseStock(value) == null) {
      return 'Enter a valid non-negative stock.';
    }
    return null;
  }
}

class AddProductDialog extends StatefulWidget {
  final String adminToken;
  final String tenantId;
  final SessionRefreshCallback? onRefreshSession;

  const AddProductDialog({
    super.key,
    required this.adminToken,
    this.tenantId = 'default-tenant',
    this.onRefreshSession,
  });

  @override
  State<AddProductDialog> createState() => _AddProductDialogState();
}

class _AddProductDialogState extends State<AddProductDialog> {
  final _formKey = GlobalKey<FormState>();
  final _creatorIdController = TextEditingController();
  final _nameController = TextEditingController();
  final _skuController = TextEditingController();
  final _categoryController = TextEditingController();
  final _imageUrlController = TextEditingController();
  final _priceController = TextEditingController();
  final _stockController = TextEditingController();

  bool _isSubmitting = false;

  @override
  void dispose() {
    _creatorIdController.dispose();
    _nameController.dispose();
    _skuController.dispose();
    _categoryController.dispose();
    _imageUrlController.dispose();
    _priceController.dispose();
    _stockController.dispose();
    super.dispose();
  }

  Map<String, dynamic> _buildPayload(int priceInPaisa, int stock) {
    final cleanImageUrl = _imageUrlController.text.trim();
    return <String, dynamic>{
      'creatorId': _creatorIdController.text.trim(),
      'name': _nameController.text.trim(),
      'sku': _skuController.text.trim().toUpperCase(),
      'category': _categoryController.text.trim(),
      if (cleanImageUrl.isNotEmpty) 'imageUrl': cleanImageUrl,
      'price': priceInPaisa,
      'stock': stock,
    };
  }

  String _mapSubmitError(Object error) {
    if (error is TimeoutException) {
      return 'Request timed out. Please try again.';
    }
    if (error is ApiException) {
      return error.message;
    }
    if (error is FormatException) {
      return error.message;
    }
    return 'Network error while adding product.';
  }

  Future<void> _submitProduct() async {
    if (_isSubmitting) return;
    if (!_formKey.currentState!.validate()) return;

    final priceInPaisa = _ProductValidatorsAndParsers.priceToPaisa(
      _priceController.text,
    );
    final stock = _ProductValidatorsAndParsers.parseStock(
      _stockController.text,
    );

    if (priceInPaisa == null || stock == null) {
      _showMessage('Please enter valid price and stock.');
      return;
    }

    setState(() => _isSubmitting = true);

    try {
      final response = await ApiClient.post(
        '/api/products',
        token: widget.adminToken,
        tenantId: widget.tenantId,
        onRefreshSession: widget.onRefreshSession,
        body: _buildPayload(priceInPaisa, stock),
      );
      if (!mounted) return;

      ApiClient.decodeResponse(response);
      ApiClient.ensureSuccess(
        response,
        allowedStatusCodes: const <int>{201},
        fallbackError: 'Could not add product.',
      );

      Navigator.of(context).pop(true);
    } catch (error) {
      if (!mounted) return;
      _showMessage(_mapSubmitError(error));
    } finally {
      if (mounted) {
        setState(() => _isSubmitting = false);
      }
    }
  }

  void _showMessage(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(message)),
    );
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: const Text('Add New Product'),
      content: SingleChildScrollView(
        child: _ProductFormBody(
          formKey: _formKey,
          enabled: !_isSubmitting,
          creatorIdController: _creatorIdController,
          nameController: _nameController,
          skuController: _skuController,
          categoryController: _categoryController,
          imageUrlController: _imageUrlController,
          priceController: _priceController,
          stockController: _stockController,
        ),
      ),
      actions: [
        TextButton(
          onPressed:
              _isSubmitting ? null : () => Navigator.of(context).pop(false),
          child: const Text('Cancel'),
        ),
        ElevatedButton(
          onPressed: _isSubmitting ? null : _submitProduct,
          child: _isSubmitting
              ? const SizedBox(
                  width: 18,
                  height: 18,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              : const Text('Save'),
        ),
      ],
    );
  }
}

class _ProductFormBody extends StatelessWidget {
  final GlobalKey<FormState> formKey;
  final bool enabled;
  final TextEditingController creatorIdController;
  final TextEditingController nameController;
  final TextEditingController skuController;
  final TextEditingController categoryController;
  final TextEditingController imageUrlController;
  final TextEditingController priceController;
  final TextEditingController stockController;

  const _ProductFormBody({
    required this.formKey,
    required this.enabled,
    required this.creatorIdController,
    required this.nameController,
    required this.skuController,
    required this.categoryController,
    required this.imageUrlController,
    required this.priceController,
    required this.stockController,
  });

  @override
  Widget build(BuildContext context) {
    return Form(
      key: formKey,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          TextFormField(
            controller: creatorIdController,
            enabled: enabled,
            decoration: const InputDecoration(
              labelText: 'Creator ID',
              helperText: 'Required for Admin product creation.',
            ),
            validator: _ProductValidatorsAndParsers.validateCreatorId,
          ),
          const SizedBox(height: 12),
          TextFormField(
            controller: nameController,
            enabled: enabled,
            maxLength: 100,
            decoration: const InputDecoration(labelText: 'Product Name'),
            validator: _ProductValidatorsAndParsers.validateName,
          ),
          TextFormField(
            controller: skuController,
            enabled: enabled,
            maxLength: 50,
            textCapitalization: TextCapitalization.characters,
            decoration: const InputDecoration(labelText: 'SKU'),
            validator: _ProductValidatorsAndParsers.validateSku,
          ),
          TextFormField(
            controller: categoryController,
            enabled: enabled,
            maxLength: 80,
            decoration: const InputDecoration(labelText: 'Category'),
            validator: _ProductValidatorsAndParsers.validateCategory,
          ),
          TextFormField(
            controller: imageUrlController,
            enabled: enabled,
            keyboardType: TextInputType.url,
            decoration: const InputDecoration(labelText: 'Image URL (optional)'),
            validator: _ProductValidatorsAndParsers.validateImageUrl,
          ),
          TextFormField(
            controller: priceController,
            enabled: enabled,
            keyboardType: const TextInputType.numberWithOptions(decimal: true),
            decoration: const InputDecoration(
              labelText: 'Price in PKR',
              hintText: '250.00',
            ),
            validator: _ProductValidatorsAndParsers.validatePrice,
          ),
          TextFormField(
            controller: stockController,
            enabled: enabled,
            keyboardType: TextInputType.number,
            decoration: const InputDecoration(labelText: 'Stock'),
            validator: _ProductValidatorsAndParsers.validateStock,
          ),
        ],
      ),
    );
  }
}

class StatCard extends StatelessWidget {
  final String title;
  final String value;
  final IconData icon;

  const StatCard({
    super.key,
    required this.title,
    required this.value,
    required this.icon,
  });

  @override
  Widget build(BuildContext context) {
    return Card(
      elevation: 2,
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Icon(icon, size: 34, color: Colors.deepPurple),
            const SizedBox(height: 8),
            Text(
              title,
              textAlign: TextAlign.center,
              style: const TextStyle(fontSize: 13, color: Colors.grey),
            ),
            const SizedBox(height: 6),
            FittedBox(
              fit: BoxFit.scaleDown,
              child: Text(
                value,
                style: const TextStyle(
                  fontSize: 17,
                  fontWeight: FontWeight.bold,
                  color: Colors.deepPurple,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
