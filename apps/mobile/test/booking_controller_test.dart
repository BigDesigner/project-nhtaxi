import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:latlong2/latlong.dart';
import 'package:nhtaxi/core/api_client.dart';
import 'package:nhtaxi/core/geocoding.dart';
import 'package:nhtaxi/core/providers.dart';
import 'package:nhtaxi/core/token_store.dart';
import 'package:nhtaxi/features/passenger/booking/booking_controller.dart';

class _BookingApi extends ApiClient {
  _BookingApi() : super(TokenStore(store: InMemorySecretStore()));

  final estimates = <Completer<Map<String, dynamic>>>[];

  @override
  Future<Map<String, dynamic>> post(
    String path, {
    Object? body,
    bool skipAuth = false,
  }) {
    expect(path, '/api/trips/estimate');
    final estimate = Completer<Map<String, dynamic>>();
    estimates.add(estimate);
    return estimate.future;
  }
}

GeoPlace _place(double latitude) =>
    GeoPlace(displayName: 'Point', point: LatLng(latitude, -71));

Map<String, dynamic> _estimate(int fare) =>
    {'distanceMiles': 1, 'estimatedFare': fare, 'currency': 'USD'};

void main() {
  test('late quotes cannot replace the selected route or revive a reset', () async {
    final api = _BookingApi();
    final container = ProviderContainer(overrides: [
      apiClientProvider.overrideWithValue(api),
    ]);
    addTearDown(container.dispose);
    final booking = container.read(bookingControllerProvider.notifier);

    booking.setPickup(_place(44));
    booking.setDropoff(_place(45));
    booking.setDropoff(_place(46));
    expect(await booking.submit(), isNull);

    api.estimates[1].complete(_estimate(35));
    await Future<void>.delayed(Duration.zero);
    api.estimates[0].complete(_estimate(25));
    await Future<void>.delayed(Duration.zero);
    expect(container.read(bookingControllerProvider).estimate?.estimatedFare, 35);

    booking.setDropoff(_place(47));
    booking.reset();
    api.estimates[2].complete(_estimate(45));
    await Future<void>.delayed(Duration.zero);
    expect(container.read(bookingControllerProvider).estimate, isNull);
    expect(container.read(bookingControllerProvider).canSubmit, isFalse);
  });
}
