import 'package:flutter/material.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:latlong2/latlong.dart';

import '../../../core/geocoding.dart';
import '../../../core/location_service.dart';
import '../../../core/providers.dart';
import '../../../core/fare_range.dart';
import '../../../widgets/app_back_button.dart';
import '../../../widgets/error_banner.dart';
import '../../../widgets/map_markers.dart';
import 'address_search_sheet.dart';
import 'booking_controller.dart';
import 'pin_picker_screen.dart';

/// North Conway, NH — the single service area (L21).
const _serviceAreaCenter = LatLng(44.0537, -71.1281);

enum _PickMethod { currentLocation, search, map }

class BookingScreen extends ConsumerStatefulWidget {
  const BookingScreen({super.key});

  @override
  ConsumerState<BookingScreen> createState() => _BookingScreenState();
}

class _BookingScreenState extends ConsumerState<BookingScreen> {
  final _mapController = MapController();
  bool _locating = false;
  String? _locationNotice;

  @override
  void dispose() {
    _mapController.dispose();
    super.dispose();
  }

  @override
  void initState() {
    super.initState();
    // Offer the device's location as the pickup straight away — typing your
    // own address to get picked up where you're standing is busywork.
    WidgetsBinding.instance.addPostFrameCallback((_) => _useCurrentLocation(silent: true));
  }

  Future<void> _useCurrentLocation({bool silent = false}) async {
    if (!mounted || _locating) return;
    final previousPickup = ref.read(bookingControllerProvider).pickup;
    if (silent && previousPickup != null) return;
    setState(() => _locating = true);
    final result = await ref.read(locationServiceProvider).current();
    if (!mounted) return;

    if (!result.isSuccess) {
      // On first load we ask quietly: a refusal just leaves the field empty
      // for them to type into. Only complain if they explicitly asked.
      setState(() {
        _locating = false;
        if (!silent) _locationNotice = LocationService.messageFor(result.failure!);
      });
      return;
    }

    final point = result.point!;
    String? address;
    try {
      address = await ref.read(geocodingProvider).reverse(point);
    } catch (_) {
      // A valid GPS fix is still usable when the address service is unavailable.
    }
    if (!mounted) return;
    setState(() => _locating = false);
    if (ref.read(bookingControllerProvider).pickup != previousPickup) return;
    ref.read(bookingControllerProvider.notifier).setPickup(
          GeoPlace(displayName: address ?? 'Current location', point: point),
        );
    setState(() => _locationNotice = null);
    _fitToSelection();
  }

  Future<void> _pick({required bool isPickup}) async {
    final choice = await showModalBottomSheet<_PickMethod>(
      context: context,
      builder: (context) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (isPickup)
              ListTile(
                leading: const Icon(Icons.my_location),
                title: const Text('Use my current location'),
                onTap: () => Navigator.pop(context, _PickMethod.currentLocation),
              ),
            ListTile(
              leading: const Icon(Icons.search),
              title: const Text('Search for an address'),
              onTap: () => Navigator.pop(context, _PickMethod.search),
            ),
            ListTile(
              leading: const Icon(Icons.map_outlined),
              title: const Text('Pick on the map'),
              onTap: () => Navigator.pop(context, _PickMethod.map),
            ),
          ],
        ),
      ),
    );
    if (choice == null || !mounted) return;

    switch (choice) {
      case _PickMethod.currentLocation:
        await _useCurrentLocation();
      case _PickMethod.search:
        await _pickBySearch(isPickup: isPickup);
      case _PickMethod.map:
        await _pickOnMap(isPickup: isPickup);
    }
  }

  Future<void> _pickBySearch({required bool isPickup}) async {
    final place = await showModalBottomSheet<GeoPlace>(
      context: context,
      isScrollControlled: true,
      builder: (_) => AddressSearchSheet(title: isPickup ? 'Pickup location' : 'Where to?'),
    );
    if (place == null || !mounted) return;

    // A search result is a best guess — a street address can be a long way
    // from the door you actually want. Let them eyeball it and nudge the pin;
    // confirming without touching anything keeps exactly what they searched.
    final confirmed = await _confirmOnMap(
      place.point,
      title: isPickup ? 'Confirm pickup' : 'Confirm destination',
      isPickup: isPickup,
      address: place.displayName,
    );
    if (confirmed == null || !mounted) return;
    _apply(confirmed, isPickup: isPickup);
  }

  Future<void> _pickOnMap({required bool isPickup}) async {
    final state = ref.read(bookingControllerProvider);
    final start = (isPickup ? state.pickup?.point : state.dropoff?.point) ??
        state.pickup?.point ??
        _serviceAreaCenter;
    final picked = await _confirmOnMap(
      start,
      title: isPickup ? 'Set pickup' : 'Set destination',
      isPickup: isPickup,
    );
    if (picked == null || !mounted) return;
    _apply(picked, isPickup: isPickup);
  }

  Future<GeoPlace?> _confirmOnMap(
    LatLng point, {
    required String title,
    required bool isPickup,
    String? address,
  }) {
    return Navigator.of(context).push<GeoPlace>(
      MaterialPageRoute(
        builder: (_) => PinPickerScreen(
          title: title,
          initial: point,
          isPickup: isPickup,
          initialAddress: address,
        ),
      ),
    );
  }

  void _apply(GeoPlace place, {required bool isPickup}) {
    final controller = ref.read(bookingControllerProvider.notifier);
    isPickup ? controller.setPickup(place) : controller.setDropoff(place);
    _fitToSelection();
  }

  /// Keeps both pins on screen once they're known, so the passenger can see
  /// the whole route rather than one arbitrary end of it.
  void _fitToSelection() {
    final state = ref.read(bookingControllerProvider);
    final points = [
      if (state.pickup != null) state.pickup!.point,
      if (state.dropoff != null) state.dropoff!.point,
    ];
    if (points.isEmpty) return;
    if (points.length == 1) {
      _mapController.move(points.first, 15);
      return;
    }
    _mapController.fitCamera(
      CameraFit.bounds(bounds: LatLngBounds.fromPoints(points), padding: const EdgeInsets.all(64)),
    );
  }

  Future<void> _submit() async {
    final trip = await ref.read(bookingControllerProvider.notifier).submit();
    if (trip == null || !mounted) return;
    ref.read(bookingControllerProvider.notifier).reset();
    context.go('/home/trip/${trip.id}');
  }

  @override
  Widget build(BuildContext context) {
    final state = ref.watch(bookingControllerProvider);

    return Scaffold(
      appBar: AppBar(title: const Text('Request a trip'), leading: const AppBackButton()),
      body: Column(
        children: [
          Expanded(
            child: Stack(
              children: [
                FlutterMap(
                  mapController: _mapController,
                  options: const MapOptions(initialCenter: _serviceAreaCenter, initialZoom: 13),
                  children: [
                    TileLayer(
                      urlTemplate: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
                      // OSM tile usage policy requires identifying the app.
                      userAgentPackageName: 'com.gnncab.gnncab',
                    ),
                    MarkerLayer(
                      markers: [
                        if (state.pickup != null)
                          Marker(
                            point: state.pickup!.point,
                            // Matches PickupMarker's own size, or the halo
                            // gets clipped at its widest.
                            width: 56,
                            height: 56,
                            child: const TripPointMarker.pickup(),
                          ),
                        if (state.dropoff != null)
                          Marker(
                            point: state.dropoff!.point,
                            width: 56,
                            height: 56,
                            child: const TripPointMarker.destination(),
                          ),
                      ],
                    ),
                    const RichAttributionWidget(
                      attributions: [TextSourceAttribution('OpenStreetMap contributors')],
                    ),
                  ],
                ),
              ],
            ),
          ),
          _BookingPanel(
            state: state,
            locating: _locating,
            locationNotice: _locationNotice,
            onClearPreferredDriver: () => ref.read(bookingControllerProvider.notifier).clearPreferredDriver(),
            onPickPickup: () => _pick(isPickup: true),
            onPickDropoff: () => _pick(isPickup: false),
            onUseCurrentLocation: () => _useCurrentLocation(),
            onSubmit: _submit,
          ),
        ],
      ),
    );
  }
}

class _BookingPanel extends StatelessWidget {
  const _BookingPanel({
    required this.state,
    required this.locating,
    required this.locationNotice,
    required this.onPickPickup,
    required this.onPickDropoff,
    required this.onUseCurrentLocation,
    required this.onSubmit,
    required this.onClearPreferredDriver,
  });

  final BookingState state;
  final bool locating;
  final String? locationNotice;
  final VoidCallback onPickPickup;
  final VoidCallback onPickDropoff;
  final VoidCallback onUseCurrentLocation;
  final VoidCallback onSubmit;
  final VoidCallback onClearPreferredDriver;

  @override
  Widget build(BuildContext context) {
    final preferred = state.preferredDriver;

    return Material(
      elevation: 8,
      child: SafeArea(
        top: false,
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              // Carried over from the driver map. Says plainly that it's a
              // first offer, so nobody is surprised when someone else turns
              // up — and can be dropped without leaving the screen.
              if (preferred != null) ...[
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                  decoration: BoxDecoration(
                    color: Theme.of(context).colorScheme.primaryContainer,
                    borderRadius: BorderRadius.circular(8),
                  ),
                  child: Row(
                    children: [
                      const Icon(Icons.person_pin_circle, size: 20),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          'Asking ${preferred.firstName} first — if they are busy we will find the nearest driver.',
                          style: Theme.of(context).textTheme.bodySmall,
                        ),
                      ),
                      IconButton(
                        tooltip: 'Any driver',
                        icon: const Icon(Icons.close, size: 18),
                        onPressed: onClearPreferredDriver,
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 8),
              ],
              _AddressRow(
                isPickup: true,
                label: 'Pickup',
                value: locating ? 'Finding your location…' : state.pickup?.shortName,
                onTap: onPickPickup,
                trailing: IconButton(
                  tooltip: 'Use my current location',
                  icon: locating
                      ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
                      : const Icon(Icons.my_location),
                  onPressed: locating ? null : onUseCurrentLocation,
                ),
              ),
              if (locationNotice != null)
                Padding(
                  padding: const EdgeInsets.only(top: 4, bottom: 4),
                  child: Text(locationNotice!, style: Theme.of(context).textTheme.bodySmall),
                ),
              const Divider(height: 8),
              _AddressRow(
                isPickup: false,
                label: 'Destination',
                value: state.dropoff?.shortName,
                onTap: onPickDropoff,
              ),
              if (state.error != null) ...[
                const SizedBox(height: 12),
                ErrorBanner(message: state.error!),
              ],
              if (state.isEstimating) ...[
                const SizedBox(height: 16),
                const LinearProgressIndicator(),
              ],
              if (state.estimate != null) ...[
                const SizedBox(height: 12),
                Container(
                  padding: const EdgeInsets.all(12),
                  decoration: BoxDecoration(
                    color: Theme.of(context).colorScheme.surfaceContainerHighest,
                    borderRadius: BorderRadius.circular(8),
                  ),
                  child: Row(
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: [
                      Text('${state.estimate!.distanceMiles.toStringAsFixed(1)} mi'),
                      // The quote leads, because that's what they'll actually
                      // pay; the ceiling sits behind it as reassurance rather
                      // than competing with it for attention.
                      Text(
                        formatFare(state.estimate!.estimatedFare, currency: state.estimate!.currency),
                        style: Theme.of(context).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.bold),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 4),
                Text(
                  'Pay the driver in cash — ${fareCeilingNote(
                    state.estimate!.estimatedFare,
                    currency: state.estimate!.currency,
                  )}.',
                  style: Theme.of(context).textTheme.bodySmall,
                  textAlign: TextAlign.center,
                ),
              ],
              const SizedBox(height: 12),
              FilledButton(
                onPressed: state.canSubmit ? onSubmit : null,
                style: FilledButton.styleFrom(padding: const EdgeInsets.symmetric(vertical: 16)),
                child: state.isSubmitting
                    ? const SizedBox(height: 20, width: 20, child: CircularProgressIndicator(strokeWidth: 2))
                    : const Text('Request trip'),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _AddressRow extends StatelessWidget {
  const _AddressRow({
    required this.isPickup,
    required this.label,
    required this.value,
    required this.onTap,
    this.trailing,
  });

  /// Drives the marker shown, so the row matches its pin on the map above.
  final bool isPickup;
  final String label;
  final String? value;
  final VoidCallback onTap;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: Row(
          children: [
            SizedBox(width: 20, child: Center(child: LegendDot(isPickup: isPickup))),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(label, style: Theme.of(context).textTheme.bodySmall),
                  Text(
                    value ?? 'Tap to choose',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: value == null
                        ? TextStyle(color: Theme.of(context).hintColor)
                        : Theme.of(context).textTheme.bodyLarge,
                  ),
                ],
              ),
            ),
            trailing ?? const Icon(Icons.chevron_right),
          ],
        ),
      ),
    );
  }
}
