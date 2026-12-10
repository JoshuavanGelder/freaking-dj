import React from 'react';
import { View } from 'react-native';
import { useApp } from '../store';
import { C } from '../theme';
import { Row, T, Toggle } from '../ui';
import { newTracksOn } from '../logic/rules';

/**
 * Schakelaar "Nieuwe nummers": uit = de DJ draait alleen nummers die je al kent (nieuwe voorstellen, bijsturen
 * en Live DJ, ook een Live DJ die al loopt). Eén instelling (`rules.newTracks`), op het startscherm, het Nu-scherm
 * en bij Regels.
 */
export function NewTracksSwitch({ boxed = true }: { boxed?: boolean }) {
  const { state, update } = useApp();
  const on = newTracksOn(state.rules);
  const set = (v: boolean) => update((s) => ({ ...s, rules: { ...s.rules, newTracks: v } }));
  return (
    <Row style={[{ gap: 12 }, boxed ? { backgroundColor: C.card, borderRadius: 8, paddingHorizontal: 14, paddingVertical: 10 } : null]}>
      <View style={{ flex: 1 }}>
        <T weight="semibold">Nieuwe nummers</T>
        <T size={13} color={C.muted}>
          {on ? `Ongeveer 1 nieuw per ${state.rules.newEvery} bekende` : 'Uit: alleen nummers die je al kent'}
        </T>
      </View>
      <Toggle on={on} onChange={set} label="Nieuwe nummers" />
    </Row>
  );
}
