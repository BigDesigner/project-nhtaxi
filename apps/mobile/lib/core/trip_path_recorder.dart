import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'api_client.dart';
import 'providers.dart';

/// Records where the car actually went while a passenger is aboard.
///
/// This is **evidence, not billing**. The fare comes from asking a routing
/// engine what the journey between pickup and dropoff should cost, and that
/// stays true regardless of what this records — summing these points would let
/// GPS jitter inflate every trip and would make the price depend on the
/// quality of a phone's signal. What the path answers is the question routing
/// cannot: where was this car, and when. That is what matters when a passenger
/// disputes a trip or the office needs to know why a job took an hour.
///
/// Two decisions worth keeping:
///
///  * **Points carry the time the device saw them, not the time the server
///    received them.** North Conway has real dead spots; a phone coming back
///    into signal on the Kancamagus uploads a backlog, and the order that
///    matters is the order it was driven.
///  * **A failed upload keeps its points.** They go back on the front of the
///    buffer and go out with the next flush. Dropping them would mean the one
///    stretch of road with no coverage is exactly the stretch missing from the
///    record — which is the stretch someone will eventually ask about.
class TripPathRecorder {
  TripPathRecorder(this._ref);

  final Ref _ref;

  /// Roughly one point per street. Often enough to draw a recognisable route,
  /// rare enough that a full shift is a few hundred rows rather than tens of
  /// thousands — the free tier's write allowance is generous but not infinite.
  static const sampleInterval = Duration(seconds: 30);

  /// Matches the server's per-request cap.
  static const _maxBatch = 200;

  Timer? _timer;
  _PathRecording? _recording;

  bool get isRecording => _recording != null;

  /// Starts recording for [tripId]. Safe to call repeatedly for the same trip.
  void start(String tripId) {
    if (_recording?.tripId == tripId) return;
    unawaited(stop());
    final recording = _PathRecording(tripId, _ref.read(apiClientProvider));
    _recording = recording;
    _timer = Timer.periodic(sampleInterval, (_) => _sample(recording));
    // Don't wait 30 seconds for the first point — the pickup itself is the
    // most useful one on the whole path.
    unawaited(_sample(recording));
  }

  /// Stops recording and makes a final attempt to send whatever is buffered.
  Future<void> stop() async {
    _timer?.cancel();
    _timer = null;
    final recording = _recording;
    _recording = null;
    if (recording == null) return;
    await recording.upload;
    while (recording.points.isNotEmpty && await _flush(recording)) {}
  }

  Future<void> _sample(_PathRecording recording) async {
    if (recording.sampling) return;
    recording.sampling = true;
    final location = _ref.read(locationServiceProvider);
    final result = await location.current().whenComplete(() => recording.sampling = false);
    if (_recording != recording) return;
    final point = result.point;
    // A refused or unavailable fix is not an error worth interrupting a
    // driving job for — the next sample may well succeed.
    if (point == null) return;

    recording.points.add({
      'lat': point.latitude,
      'lng': point.longitude,
      'recordedAt': DateTime.now().toUtc().toIso8601String(),
    });
    if (recording.upload != null) return;
    final upload = _flush(recording);
    recording.upload = upload;
    try {
      await upload;
    } finally {
      recording.upload = null;
    }
  }

  Future<bool> _flush(_PathRecording recording) async {
    final batch = recording.points.take(_maxBatch).toList();
    try {
      await recording.api.post(
            '/api/trips/${recording.tripId}/breadcrumbs',
            body: {'points': batch},
          );
    } on ApiException catch (e) {
      // 400 means the server has closed this trip's path — the points have
      // nowhere to go and retrying forever would just spin. Anything else is
      // treated as transient: put them back and try again next tick.
      if (e.statusCode != 400) return false;
      recording.points.clear();
      return false;
    }
    recording.points.removeRange(0, batch.length);
    return true;
  }
}

class _PathRecording {
  _PathRecording(this.tripId, this.api);

  final String tripId;
  final ApiClient api;
  final List<Map<String, dynamic>> points = [];
  Future<bool>? upload;
  bool sampling = false;
}

final tripPathRecorderProvider = Provider<TripPathRecorder>((ref) {
  final recorder = TripPathRecorder(ref);
  ref.onDispose(recorder.stop);
  return recorder;
});
