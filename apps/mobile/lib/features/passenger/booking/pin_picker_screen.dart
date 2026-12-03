import 'package:flutter/material.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:latlong2/latlong.dart';

import '../../../core/geocoding.dart';
import '../../../core/providers.dart';
import '../../../widgets/map_markers.dart';

/// Confirm-or-adjust a location on the map.
///
/// The pin is fixed to the centre of the screen and the map moves underneath
/// it, rather than the pin being dragged. Dragging a small target with the
/// same finger that pans the map is fiddly on a phone and fights the map's
/// own gestures; moving the map under a fixed pin is what every mapping app
/// settled on, and it works identically with touch and mouse.
class PinPickerScreen extends ConsumerStatefulWidget {
  const PinPickerScreen({
    super.key,
    required this.title,
    required this.initial,
    required this.isPickup,
    this.initialAddress,
  });

  final String title;
  final LatLng initial;

  /// Picks which marker to show, so the pin being placed matches the one that
  /// will appear on the booking map afterwards.
  final bool isPickup;
  final String? initialAddress;

  @override
  ConsumerState<PinPickerScreen> createState() => _PinPickerScreenState();
}

class _PinPickerScreenState extends ConsumerState<PinPickerScreen> {
  final _mapController = MapController();
  late LatLng _point = widget.initial;
  late String? _address = widget.initialAddress;
  int _pinRevision = 0;
  bool _resolving = false;

  @override
  void dispose() {
    _mapController.dispose();
    super.dispose();
  }

  void _onMapMoved(MapCamera camera, bool hasGesture) {
    if (camera.center == _point) return;
    setState(() {
      _point = camera.center;
      _address = null;
      _pinRevision++;
    });
  }

  Future<void> _confirm() async {
    if (_resolving) return;
    final target = _point;
    final revision = _pinRevision;
    var address = _address;
    if (address == null) {
      setState(() => _resolving = true);
      try {
        address = await ref.read(geocodingProvider).reverse(target);
      } catch (_) {
        // Coordinates keep the selected point usable during lookup failures.
      }
      if (!mounted) return;
      setState(() => _resolving = false);
      if (revision != _pinRevision) return;
    }

    final label = address ??
        '${target.latitude.toStringAsFixed(5)}, ${target.longitude.toStringAsFixed(5)}';
    Navigator.of(context).pop(GeoPlace(displayName: label, point: target));
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(widget.title)),
      body: Column(
        children: [
          Expanded(
            child: Stack(
              alignment: Alignment.center,
              children: [
                FlutterMap(
                  mapController: _mapController,
                  options: MapOptions(
                    initialCenter: widget.initial,
                    initialZoom: 16,
                    onPositionChanged: _onMapMoved,
                  ),
                  children: [
                    TileLayer(
                      urlTemplate: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
                      userAgentPackageName: 'com.gnncab.gnncab',
                    ),
                    const RichAttributionWidget(
                      attributions: [TextSourceAttribution('OpenStreetMap contributors')],
                    ),
                  ],
                ),
                // Both markers are dots centred on their point, so this sits
                // dead centre — no offset to compensate for a pin's tip.
                IgnorePointer(
                  child: widget.isPickup ? const TripPointMarker.pickup() : const TripPointMarker.destination(),
                ),
                Positioned(
                  top: 12,
                  left: 12,
                  right: 12,
                  child: Card(
                    color: Theme.of(context).colorScheme.surface.withValues(alpha: 0.95),
                    child: const Padding(
                      padding: EdgeInsets.all(12),
                      child: Text('Move the map to place the pin exactly where you want it.'),
                    ),
                  ),
                ),
              ],
            ),
          ),
          Material(
            elevation: 8,
            child: SafeArea(
              top: false,
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Row(
                      children: [
                        LegendDot(isPickup: widget.isPickup),
                        const SizedBox(width: 12),
                        Expanded(
                          child: _resolving
                              ? Row(
                                  children: [
                                    const SizedBox(
                                        width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2)),
                                    const SizedBox(width: 8),
                                    Text('Finding address…', style: Theme.of(context).textTheme.bodySmall),
                                  ],
                                )
                              : Text(
                                  _address ?? 'Confirm to look up the address at this pin',
                                  maxLines: 2,
                                  overflow: TextOverflow.ellipsis,
                                ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 12),
                    FilledButton(
                      onPressed: _resolving ? null : _confirm,
                      style: FilledButton.styleFrom(padding: const EdgeInsets.symmetric(vertical: 16)),
                      child: const Text('Confirm this location'),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}
