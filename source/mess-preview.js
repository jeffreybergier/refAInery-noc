// Synthetic-only. The preview listener explicitly opts in; production does not.
export const messPreviewData = {
  conversations: [
    { id: 'fixture-direct', title: 'Fixture chat', service: 'LINE · Direct', messages: [
      { sender: 'Robin', text: 'Does the schedule still work for tomorrow?', time: '09:04' },
      { sender: 'You', text: 'Yes! See you at nine. ☕', time: '09:07' },
    ] },
    { id: 'fixture-group', title: 'Fixture group', service: 'Matrix · Group', messages: [
      { sender: 'Sam', text: 'I put the notes in the shared folder.', time: '14:12' },
      { sender: 'Alex', text: 'Thanks, I’ll take a look.', time: '14:15' },
    ] },
  ],
};
